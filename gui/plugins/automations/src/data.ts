import type Database from "better-sqlite3";
import {
  cloudLoginName,
  type CloudLoginProvider,
} from "@cloudroom/domain/cloud-login";
import { createAutomationId, createAutomationRunId } from "./ids.js";
import { computeNextRecurringTime } from "./schedule-helpers.js";
import { scriptAgents } from "./script-files.js";
import {
  automationExecutionSchema,
  automationResponseSchema,
  automationRunResponseSchema,
  automationTriggerSchema,
  legacyEmptyPromptAutomationResponseSchema,
  repairableAutomationExecutionSchema,
  type AutomationAgentSummary,
  type AutomationExecution,
  type AutomationFailureKind,
  type AutomationOrigin,
  type AutomationPause,
  type AutomationPauseReason,
  type AutomationReadProblem,
  type AutomationResponse,
  type AutomationRunMode,
  type AutomationRunResponse,
  type AutomationRunStatus,
  type AutomationRunTrigger,
  type AutomationTrigger,
  DEFAULT_LOOP_PRIORITY,
  type LoopPriority,
} from "./rpc-types.js";

const AUTOMATION_COLUMNS = `id, project_id AS projectId, target_thread_id AS targetThreadId,
  name, enabled, priority, trigger_type AS triggerType,
  trigger_config AS triggerConfig, run_mode AS runMode, execution, origin,
  created_by_thread_id AS createdByThreadId,
  next_run_at AS nextRunAt, last_run_at AS lastRunAt,
  last_finished_at AS lastFinishedAt,
  run_count AS runCount, consecutive_failures AS consecutiveFailures,
  last_run_status AS lastRunStatus,
  last_run_thread_id AS lastRunThreadId, last_error AS lastError,
  pause_reason AS pauseReason, pause_meta AS pauseMeta, retry_at AS retryAt,
  script_agents AS scriptAgentsJson,
  created_at AS createdAt, updated_at AS updatedAt`;

const AUTOMATION_RUN_COLUMNS = `id, automation_id AS automationId, run_mode AS runMode,
  thread_id AS threadId, status, trigger, skip_reason AS skipReason,
  error, failure_kind AS failureKind, output, exit_code AS exitCode,
  idempotency_key AS idempotencyKey, scheduled_for AS scheduledFor,
  started_at AS startedAt, finished_at AS finishedAt, sent_id AS sentId`;

export type Db = Database.Database;

const statements = new WeakMap<Db, Map<string, Database.Statement>>();

function stmt(db: Db, sql: string): Database.Statement {
  let cache = statements.get(db);
  if (cache === undefined) {
    cache = new Map();
    statements.set(db, cache);
  }
  let prepared = cache.get(sql);
  if (prepared === undefined) {
    prepared = db.prepare(sql);
    cache.set(sql, prepared);
  }
  return prepared;
}

export const AUTOMATION_MAX_CONSECUTIVE_FAILURES = 3;
/** Before a pause, a scheduled loop tries again 1 minute, then 15 minutes, after a failure. */
export const AUTOMATION_RETRY_DELAYS_MS = [60_000, 15 * 60_000] as const;
// A paused loop tries again on its own (ADR 20261103-235500), like Cloud loops: 1 hour, 6 hours, then daily, until 10
// failures in a row. Each try that fails adds one, so the count says how far along it is.
const PAUSE_RETRY_MS = [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
export const STOP_RETRYING = 10;
export const REVIEW_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const REVIEW_PROTECT_MS = 7 * 24 * 60 * 60_000;
export const RUNS_KEEP_MIN_PER_LOOP = 100;
export const RUNS_KEEP_MAX_PER_LOOP = 200;
export const RUNS_KEEP_SKIPPED_PER_LOOP = 50;
export const RUNS_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const THREAD_ARCHIVED_ERROR =
  "Paused because its thread is archived. Unarchive the thread to resume this loop.";
export const PROJECT_DELETED_ERROR =
  "Paused because its project was deleted";
export const THREAD_DELETED_ERROR = "target thread deleted";

export interface AutomationRow {
  id: string;
  projectId: string;
  targetThreadId: string | null;
  name: string;
  enabled: boolean;
  priority: number;
  triggerType: AutomationTrigger["triggerType"];
  triggerConfig: string;
  runMode: AutomationRunMode;
  execution: string;
  origin: AutomationOrigin;
  createdByThreadId: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastFinishedAt: number | null;
  runCount: number;
  consecutiveFailures: number;
  lastRunStatus: AutomationRunStatus | null;
  lastRunThreadId: string | null;
  lastError: string | null;
  pauseReason: AutomationPauseReason | null;
  pauseMeta: string | null;
  retryAt: number | null;
  scriptAgentsJson: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A wake event fires once and continues its own thread: a timer (`room-cli wake`) or a plan-limit retry. Every other
 *  automation is a loop. The website's isWakeEvent says the same of Cloud ones. */
export const isWakeEvent = (
  row: Pick<AutomationRow, "triggerType" | "runMode" | "targetThreadId">,
): boolean =>
  row.triggerType === "once" && row.runMode === "agent" && row.targetThreadId !== null;

export interface AutomationRunRow {
  id: string;
  automationId: string;
  runMode: AutomationRunMode;
  threadId: string | null;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  skipReason: string | null;
  error: string | null;
  failureKind: AutomationFailureKind | null;
  output: string | null;
  exitCode: number | null;
  idempotencyKey: string | null;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
  /** Core's ID for the message a same-thread run sent (#1100). */
  sentId: string | null;
}

type DecodedAutomationRow =
  | { automation: AutomationResponse }
  | { automation: AutomationReadProblem; error: Error };

interface RawAutomationRow extends Omit<AutomationRow, "enabled"> {
  enabled: 0 | 1;
}

function boolToInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

function automationRow(raw: RawAutomationRow): AutomationRow {
  return {
    ...raw,
    enabled: raw.enabled === 1,
  };
}

function requiredAutomationRow(value: unknown): AutomationRow {
  return automationRow(value as RawAutomationRow);
}

function optionalAutomationRow(value: unknown): AutomationRow | null {
  return value === undefined ? null : requiredAutomationRow(value);
}

function requiredRunRow(value: unknown): AutomationRunRow {
  return value as AutomationRunRow;
}

function optionalRunRow(value: unknown): AutomationRunRow | null {
  return value === undefined ? null : requiredRunRow(value);
}

export const migrations = [
  `CREATE TABLE IF NOT EXISTS automations (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     target_thread_id TEXT,
     name TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1,
     trigger_type TEXT NOT NULL,
     trigger_config TEXT NOT NULL,
     run_mode TEXT NOT NULL,
     execution TEXT NOT NULL,
     -- Legacy compatibility only. The plugin accepts legacy exports carrying
     -- autoArchive but no longer reads or writes this accepted-but-ignored
     -- contract field.
     auto_archive INTEGER NOT NULL DEFAULT 0,
     origin TEXT NOT NULL,
     created_by_thread_id TEXT,
     next_run_at INTEGER,
     last_run_at INTEGER,
     run_count INTEGER NOT NULL DEFAULT 0,
     last_run_status TEXT,
     last_run_thread_id TEXT,
     last_error TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS automations_project_idx
     ON automations(project_id);
   CREATE INDEX IF NOT EXISTS automations_due_idx
     ON automations(enabled, trigger_type, next_run_at);
   CREATE INDEX IF NOT EXISTS automations_target_thread_idx
     ON automations(target_thread_id);
   CREATE TABLE IF NOT EXISTS automation_runs (
     id TEXT PRIMARY KEY,
     automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
     run_mode TEXT NOT NULL,
     thread_id TEXT,
     status TEXT NOT NULL,
     trigger TEXT NOT NULL,
     skip_reason TEXT,
     error TEXT,
     output TEXT,
     exit_code INTEGER,
     idempotency_key TEXT,
     scheduled_for INTEGER NOT NULL,
     started_at INTEGER NOT NULL,
     finished_at INTEGER
   );
   CREATE INDEX IF NOT EXISTS automation_runs_automation_started_idx
     ON automation_runs(automation_id, started_at, id);
   CREATE INDEX IF NOT EXISTS automation_runs_thread_idx
     ON automation_runs(thread_id);
   CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_idempotency_idx
     ON automation_runs(automation_id, idempotency_key)
     WHERE idempotency_key IS NOT NULL;
   CREATE TABLE IF NOT EXISTS automation_thread_marks (
     thread_id TEXT PRIMARY KEY,
     automation_id TEXT NOT NULL,
     run_id TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  `UPDATE automations
   SET execution = json_set(
     execution,
     '$.permissionMode',
     CASE json_extract(execution, '$.permissionMode')
       WHEN 'workspace-write' THEN 'accept-edits'
       WHEN 'readonly' THEN 'accept-edits'
     END
   )
   WHERE run_mode = 'agent'
     AND json_extract(execution, '$.permissionMode') IN (
       'workspace-write',
       'readonly'
     );`,
  `ALTER TABLE automations
     ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
   -- Databases from before single-flight can hold several running rows for
   -- one automation (manual runs never checked). Keep the newest as the one
   -- live run and settle the rest as interrupted, deterministically, so the
   -- unique index below can be created and startup never fails closed on
   -- history. Startup reconciliation then decides the survivor's fate.
   UPDATE automation_runs
      SET status = 'skipped',
          skip_reason = 'interrupted: another run of this automation was already running when single-flight was introduced',
          finished_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE status = 'running'
      AND id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY automation_id
                   ORDER BY started_at DESC, id DESC
                 ) AS position
            FROM automation_runs
           WHERE status = 'running'
        )
        WHERE position > 1
      );
   CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_single_flight_idx
     ON automation_runs(automation_id)
     WHERE status = 'running';`,
  `CREATE TABLE IF NOT EXISTS automation_review_threads (
     thread_id TEXT PRIMARY KEY,
     automation_id TEXT,
     run_id TEXT,
     loop_name TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS automation_review_threads_created_idx
     ON automation_review_threads(created_at);
   CREATE TABLE IF NOT EXISTS automation_reviews (
     item_id TEXT PRIMARY KEY,
     reviewed_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS automation_runs_started_idx
     ON automation_runs(started_at);`,
  `ALTER TABLE automations
     ADD COLUMN priority INTEGER NOT NULL DEFAULT 3;`,
  // Core's ID for a same-thread run's message: its turn request, or queued row and content (#1100). Null keeps today's reports.
  `ALTER TABLE automation_runs ADD COLUMN sent_id TEXT;`,
  // Structured pause/retry state, cached last_finished_at, SQLite script storage, and typed failure_kind.
  `ALTER TABLE automations ADD COLUMN pause_reason TEXT;
   ALTER TABLE automations ADD COLUMN pause_meta TEXT;
   ALTER TABLE automations ADD COLUMN retry_at INTEGER;
   ALTER TABLE automations ADD COLUMN last_finished_at INTEGER;
   ALTER TABLE automations ADD COLUMN script_source TEXT;
   ALTER TABLE automations ADD COLUMN script_agents TEXT;
   ALTER TABLE automation_runs ADD COLUMN failure_kind TEXT;

   UPDATE automations
      SET last_finished_at = (
        SELECT MAX(r.finished_at)
          FROM automation_runs r
         WHERE r.automation_id = automations.id
      )
    WHERE last_finished_at IS NULL;

   UPDATE automations
      SET pause_reason = 'archived'
    WHERE enabled = 0
      AND last_error = 'Paused because its thread is archived. Unarchive the thread to resume this loop.';

   UPDATE automations
      SET pause_reason = 'sign_in',
          pause_meta = substr(
            last_error,
            instr(last_error, ' (loop waits for ') + 17,
            length(last_error) - instr(last_error, ' (loop waits for ') - 25
          ),
          last_error = substr(last_error, 1, instr(last_error, ' (loop waits for ') - 1)
    WHERE enabled = 0
      AND instr(last_error, ' (loop waits for ') > 0
      AND last_error LIKE '% (loop waits for % sign-in)';

   UPDATE automations
      SET pause_reason = 'failures',
          retry_at = next_run_at,
          next_run_at = NULL,
          last_error = CASE
            WHEN instr(last_error, ' (loop paused after ') > 0
            THEN substr(last_error, 1, instr(last_error, ' (loop paused after ') - 1)
            ELSE last_error
          END
    WHERE enabled = 0
      AND last_error LIKE '%(loop paused after % consecutive failures)';

   UPDATE automations
      SET pause_reason = 'outage',
          retry_at = next_run_at,
          next_run_at = NULL,
          last_error = substr(last_error, 24)
    WHERE enabled = 1
      AND last_error LIKE 'Cloudroom unavailable: %'
      AND consecutive_failures >= 3;

   UPDATE automations
      SET last_error = substr(last_error, 24)
    WHERE last_error LIKE 'Cloudroom unavailable: %';

   UPDATE automations
      SET last_error = substr(last_error, 10)
    WHERE last_error LIKE 'Refused: %';

   UPDATE automations
      SET pause_reason = 'project_deleted'
    WHERE enabled = 0
      AND last_error = 'Paused because its project was deleted';

   UPDATE automations
      SET pause_reason = 'thread_deleted'
    WHERE enabled = 0
      AND last_error = 'target thread deleted';

   UPDATE automation_runs
      SET failure_kind = 'refused',
          error = substr(error, 10)
    WHERE error LIKE 'Refused: %';

   UPDATE automation_runs
      SET failure_kind = 'unavailable',
          error = substr(error, 24)
    WHERE error LIKE 'Cloudroom unavailable: %';

   CREATE INDEX IF NOT EXISTS automations_retry_idx
     ON automations(retry_at)
     WHERE retry_at IS NOT NULL;
   CREATE INDEX IF NOT EXISTS automations_pause_reason_idx
     ON automations(pause_reason)
     WHERE pause_reason IS NOT NULL;`,
  // Loops on My time, Local and Cloud, and the zone each last moved to (my-time.ts).
  `CREATE TABLE my_time_loops (
     loop_id TEXT PRIMARY KEY,
     timezone TEXT NOT NULL
   );`,
];

function automationRetryDelayMs(consecutiveFailures: number): number {
  const delays = AUTOMATION_RETRY_DELAYS_MS;
  return delays[Math.min(Math.max(consecutiveFailures, 1), delays.length) - 1]!;
}

function pausedRetryAt(consecutiveFailures: number, now: number): number | null {
  if (consecutiveFailures >= STOP_RETRYING) return null;
  const step = consecutiveFailures - AUTOMATION_MAX_CONSECUTIVE_FAILURES;
  return (
    now + PAUSE_RETRY_MS[Math.min(Math.max(step, 0), PAUSE_RETRY_MS.length - 1)]!
  );
}

/** Paused loops whose auto-retry time arrived run again, keeping their failure count so one more failure pauses them
 *  again and one success clears it. Outage-held cron loops (#2656) promote the same way. Returns changed project IDs. */
export function retryPausedAutomations(db: Db, now: number): string[] {
  const rows = stmt(
    db,
    `UPDATE automations SET
       enabled = 1,
       pause_reason = NULL,
       pause_meta = NULL,
       retry_at = NULL,
       next_run_at = CASE WHEN trigger_type = 'webhook' THEN NULL ELSE @now END,
       last_error = NULL,
       updated_at = @now
     WHERE (pause_reason = 'failures' AND enabled = 0 AND consecutive_failures < @stop
         AND (retry_at <= @now OR (retry_at IS NULL AND updated_at >= @since)))
        OR (pause_reason = 'outage' AND enabled = 1 AND retry_at <= @now)
     RETURNING project_id AS projectId`,
  ).all({
    now,
    stop: STOP_RETRYING,
    since: now - 30 * 86_400_000,
  }) as { projectId: string }[];
  return [...new Set(rows.map((row) => row.projectId))];
}

/** Earliest future timestamp when the scheduler has work to do (due loop or auto-retry), or null when idle. */
export function getNextWakeAt(db: Db, after = 0): number | null {
  const row = stmt(
    db,
    `SELECT MIN(at) AS nextAt FROM (
       SELECT MIN(next_run_at) AS at
         FROM automations
        WHERE enabled = 1
          AND pause_reason IS NULL
          AND trigger_type IN ('schedule', 'interval', 'once')
          AND next_run_at IS NOT NULL
          AND next_run_at > @after
          AND NOT EXISTS (
            SELECT 1 FROM automation_runs r
             WHERE r.automation_id = automations.id AND r.status = 'running'
          )
       UNION ALL
       SELECT MIN(retry_at) AS at
         FROM automations
        WHERE retry_at IS NOT NULL
          AND retry_at > @after
          AND ((pause_reason = 'failures' AND enabled = 0 AND consecutive_failures < @stop)
            OR (pause_reason = 'outage' AND enabled = 1))
     )`,
  ).get({ after, stop: STOP_RETRYING }) as { nextAt: number | null } | undefined;
  return row?.nextAt ?? null;
}

export interface CreateAutomationInput {
  id?: string;
  projectId: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  runMode: AutomationRunMode;
  execution: AutomationExecution;
  origin: AutomationOrigin;
  createdByThreadId: string | null;
  nextRunAt: number | null;
  priority?: number;
}

export interface UpdateAutomationInput {
  name?: string;
  priority?: number;
  trigger?: AutomationTrigger;
  execution?: AutomationExecution;
  targetThreadId?: string | null;
  nextRunAt?: number | null;
}

function serializeTrigger(trigger: AutomationTrigger): string {
  return JSON.stringify(trigger);
}

/** Strips inline `script` from the stored execution JSON; script content lives in `script_source`. */
function splitExecutionForStorage(execution: AutomationExecution): {
  executionJson: string;
  scriptSource?: string;
  scriptAgentsJson?: string;
} {
  const parsed = automationExecutionSchema.parse(execution);
  if (parsed.mode !== "script") {
    return { executionJson: JSON.stringify(parsed) };
  }
  const { script, ...meta } = parsed;
  return {
    executionJson: JSON.stringify(meta),
    ...(script !== undefined
      ? {
          scriptSource: script,
          scriptAgentsJson: JSON.stringify(scriptAgents(script)),
        }
      : {}),
  };
}

export function parseAutomationTrigger(
  triggerConfig: string,
): AutomationTrigger {
  return automationTriggerSchema.parse(JSON.parse(triggerConfig));
}

export function parseAutomationExecution(
  execution: string,
): AutomationExecution {
  return automationExecutionSchema.parse(JSON.parse(execution));
}

function parseRepairableAutomationExecution(
  execution: string,
): AutomationExecution {
  return repairableAutomationExecutionSchema.parse(JSON.parse(execution));
}

export function parseCachedScriptAgents(
  row: Pick<AutomationRow, "runMode" | "scriptAgentsJson">,
): AutomationAgentSummary[] | undefined {
  if (row.runMode !== "script") return undefined;
  if (!row.scriptAgentsJson) return [];
  try {
    return JSON.parse(row.scriptAgentsJson) as AutomationAgentSummary[];
  } catch {
    return [];
  }
}

function pauseFromRow(row: AutomationRow): AutomationPause | null {
  if (row.pauseReason === null) return null;
  return {
    reason: row.pauseReason,
    ...(row.pauseReason === "failures"
      ? { failures: row.consecutiveFailures }
      : {}),
    ...(row.pauseMeta ? { providerId: row.pauseMeta } : {}),
    ...(row.retryAt !== null ? { retryAt: row.retryAt } : {}),
  };
}

function automationResponseValue(
  row: AutomationRow,
  trigger: AutomationTrigger,
  execution: AutomationExecution,
) {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    enabled: row.enabled,
    priority: row.priority as LoopPriority,
    trigger,
    execution,
    origin: row.origin,
    createdByThreadId: row.createdByThreadId,
    nextRunAt: row.enabled ? (row.nextRunAt ?? row.retryAt) : null,
    lastRunAt: row.lastRunAt,
    runCount: row.runCount,
    lastRunStatus: row.lastRunStatus,
    lastRunThreadId: row.lastRunThreadId,
    lastError: row.lastError,
    pause: pauseFromRow(row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function invalidAutomationRow(
  row: AutomationRow,
  error: Error,
): DecodedAutomationRow {
  return {
    automation: {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      problem: "invalid-stored-data",
    },
    error,
  };
}

function assertAutomationStoredFields(
  row: AutomationRow,
  trigger: AutomationTrigger,
  execution: AutomationExecution,
): void {
  if (row.triggerType !== trigger.triggerType) {
    throw new Error(`Automation ${row.id} has inconsistent trigger data`);
  }
  if (row.runMode !== execution.mode) {
    throw new Error(`Automation ${row.id} has inconsistent execution mode`);
  }
  const targetThreadId =
    execution.mode === "agent" ? (execution.targetThreadId ?? null) : null;
  if (row.targetThreadId !== targetThreadId) {
    throw new Error(`Automation ${row.id} has inconsistent target thread`);
  }
}

export function decodeAutomationRow(row: AutomationRow): DecodedAutomationRow {
  let value: ReturnType<typeof automationResponseValue>;
  try {
    const trigger = parseAutomationTrigger(row.triggerConfig);
    const execution = parseRepairableAutomationExecution(row.execution);
    assertAutomationStoredFields(row, trigger, execution);
    value = automationResponseValue(row, trigger, execution);
  } catch (error) {
    return invalidAutomationRow(
      row,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  const canonical = automationResponseSchema.safeParse(value);
  if (canonical.success) {
    return { automation: canonical.data };
  }
  const missingPrompt =
    legacyEmptyPromptAutomationResponseSchema.safeParse(value);
  return missingPrompt.success
    ? {
        automation: {
          ...missingPrompt.data,
          problem: "missing-agent-prompt",
        },
        error: canonical.error,
      }
    : invalidAutomationRow(row, canonical.error);
}

export function toAutomationResponse(row: AutomationRow): AutomationResponse {
  const decoded = decodeAutomationRow(row);
  if ("error" in decoded) throw decoded.error;
  return decoded.automation;
}

export function toAutomationRunResponse(
  row: AutomationRunRow,
): AutomationRunResponse {
  return automationRunResponseSchema.parse({
    id: row.id,
    automationId: row.automationId,
    runMode: row.runMode,
    threadId: row.threadId,
    status: row.status,
    trigger: row.trigger,
    skipReason: row.skipReason,
    error: row.error,
    output: row.output,
    exitCode: row.exitCode,
    scheduledFor: row.scheduledFor,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  });
}

export function createAutomation(
  db: Db,
  input: CreateAutomationInput,
): AutomationRow {
  const now = Date.now();
  const id = input.id ?? createAutomationId();
  const stored = splitExecutionForStorage(input.execution);
  stmt(
    db,
    `INSERT INTO automations (
       id, project_id, target_thread_id, name, enabled, priority, trigger_type,
       trigger_config, run_mode, execution, origin,
       created_by_thread_id, next_run_at, last_run_at, last_finished_at,
       run_count, last_run_status, last_run_thread_id, last_error,
       pause_reason, pause_meta, retry_at, script_source, script_agents,
       created_at, updated_at
     ) VALUES (
       @id, @projectId, @targetThreadId, @name, @enabled, @priority, @triggerType,
       @triggerConfig, @runMode, @execution, @origin,
       @createdByThreadId, @nextRunAt, NULL, NULL,
       0, NULL, NULL, NULL,
       NULL, NULL, NULL, @scriptSource, @scriptAgents,
       @now, @now
     )`,
  ).run({
    id,
    projectId: input.projectId,
    targetThreadId:
      input.execution.mode === "agent"
        ? (input.execution.targetThreadId ?? null)
        : null,
    name: input.name,
    enabled: boolToInt(input.enabled),
    priority: input.priority ?? DEFAULT_LOOP_PRIORITY,
    triggerType: input.trigger.triggerType,
    triggerConfig: serializeTrigger(input.trigger),
    runMode: input.runMode,
    execution: stored.executionJson,
    origin: input.origin,
    createdByThreadId: input.createdByThreadId,
    nextRunAt: input.nextRunAt,
    scriptSource: stored.scriptSource ?? null,
    scriptAgents: stored.scriptAgentsJson ?? null,
    now,
  });
  const created = getAutomation(db, id);
  if (!created) throw new Error("failed to create automation");
  return created;
}

export function getAutomation(db: Db, id: string): AutomationRow | null {
  return optionalAutomationRow(
    stmt(db, `SELECT ${AUTOMATION_COLUMNS} FROM automations WHERE id = ?`).get(
      id,
    ),
  );
}

export function getAutomationScriptSource(
  db: Db,
  automationId: string,
): string | null {
  const row = stmt(
    db,
    `SELECT script_source AS scriptSource FROM automations WHERE id = ?`,
  ).get(automationId) as { scriptSource: string | null } | undefined;
  return row?.scriptSource ?? null;
}

export function setAutomationScriptSource(
  db: Db,
  args: { automationId: string; source: string; agentsJson: string },
): void {
  stmt(
    db,
    `UPDATE automations
        SET script_source = @source,
            script_agents = @agentsJson
      WHERE id = @automationId`,
  ).run(args);
}

export function listUnmigratedScriptAutomations(
  db: Db,
): { id: string; execution: string; scriptSource: string | null }[] {
  return stmt(
    db,
    `SELECT id, execution, script_source AS scriptSource
       FROM automations
      WHERE run_mode = 'script'
        AND (script_source IS NULL OR script_agents IS NULL)`,
  ).all() as { id: string; execution: string; scriptSource: string | null }[];
}

export function getAutomationForProject(
  db: Db,
  args: { projectId: string; automationId: string },
): AutomationRow | null {
  const row = getAutomation(db, args.automationId);
  return row?.projectId === args.projectId ? row : null;
}

export function listAutomationsForProject(
  db: Db,
  projectId: string,
): AutomationRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS}
       FROM automations
      WHERE project_id = ?
      ORDER BY created_at DESC, id DESC`,
  )
    .all(projectId)
    .map(requiredAutomationRow);
}

/** Enabled webhook loops: the ones whose events this Mac asks the website for (src/hooks.ts). */
export function listEnabledWebhookAutomations(db: Db): AutomationRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS}
       FROM automations
      WHERE enabled = 1 AND pause_reason IS NULL AND trigger_type = 'webhook'
      ORDER BY created_at, id
      LIMIT 100`,
  )
    .all()
    .map(requiredAutomationRow);
}

export function listAllAutomations(db: Db): AutomationRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS}
       FROM automations
      ORDER BY created_at DESC, id DESC`,
  )
    .all()
    .map(requiredAutomationRow);
}

export function updateAutomation(
  db: Db,
  args: {
    projectId: string;
    automationId: string;
    patch: UpdateAutomationInput;
    /** A run's own write (backoff, --if-changed, report) keeps a failure pause's age: its quiet label and legacy retry window (#4147). */
    keepPauseAge?: boolean;
    /** An edit's next slot: a loop waiting for its agent's sign-in goes on then if the edit gives it another agent (#609). */
    signInNextRunAt?: number | null;
  },
): AutomationRow | null {
  const existing = getAutomationForProject(db, args);
  if (!existing) return null;
  const trigger =
    args.patch.trigger ?? parseAutomationTrigger(existing.triggerConfig);
  const execution =
    args.patch.execution ?? parseAutomationExecution(existing.execution);
  const stored = splitExecutionForStorage(execution);
  const now = Date.now();
  const clearScript = execution.mode !== "script";
  const updateScript = stored.scriptSource !== undefined;
  const endSignIn =
    args.signInNextRunAt !== undefined &&
    existing.pauseReason === "sign_in" &&
    signInAgent({ execution: stored.executionJson }) !== existing.pauseMeta;
  const updated: AutomationRow = {
    ...existing,
    ...(endSignIn && {
      enabled: true,
      pauseReason: null,
      pauseMeta: null,
      retryAt: null,
      lastError: null,
    }),
    name: args.patch.name ?? existing.name,
    priority: args.patch.priority ?? existing.priority,
    triggerType: trigger.triggerType,
    triggerConfig: serializeTrigger(trigger),
    runMode: execution.mode,
    execution: stored.executionJson,
    targetThreadId:
      args.patch.targetThreadId !== undefined
        ? args.patch.targetThreadId
        : execution.mode === "agent"
          ? (execution.targetThreadId ?? null)
          : null,
    nextRunAt: endSignIn
      ? (args.signInNextRunAt ?? null)
      : args.patch.nextRunAt !== undefined
        ? args.patch.nextRunAt
        : existing.nextRunAt,
    scriptAgentsJson: clearScript
      ? null
      : updateScript
        ? (stored.scriptAgentsJson ?? null)
        : existing.scriptAgentsJson,
    updatedAt: now,
  };
  toAutomationResponse(updated);
  stmt(
    db,
    `UPDATE automations SET
       name = @name,
       priority = @priority,
       trigger_type = @triggerType,
       trigger_config = @triggerConfig,
       run_mode = @runMode,
       execution = @execution,
       target_thread_id = @targetThreadId,
       next_run_at = @nextRunAt,
       enabled = CASE WHEN @endSignIn = 1 THEN 1 ELSE enabled END,
       pause_reason = CASE WHEN @endSignIn = 1 THEN NULL ELSE pause_reason END,
       pause_meta = CASE WHEN @endSignIn = 1 THEN NULL ELSE pause_meta END,
       retry_at = CASE WHEN @endSignIn = 1 THEN NULL ELSE retry_at END,
       last_error = CASE WHEN @endSignIn = 1 THEN NULL ELSE last_error END,
       script_source = CASE
         WHEN @clearScript = 1 THEN NULL
         WHEN @updateScript = 1 THEN @scriptSource
         ELSE script_source
       END,
       script_agents = CASE
         WHEN @clearScript = 1 THEN NULL
         WHEN @updateScript = 1 THEN @scriptAgents
         ELSE script_agents
       END,
       updated_at = CASE
         WHEN @keepPauseAge = 1 AND enabled = 0 AND pause_reason = 'failures' THEN updated_at
         ELSE @now
       END
     WHERE id = @automationId AND project_id = @projectId`,
  ).run({
    automationId: updated.id,
    projectId: updated.projectId,
    name: updated.name,
    priority: updated.priority,
    triggerType: updated.triggerType,
    triggerConfig: updated.triggerConfig,
    runMode: updated.runMode,
    execution: updated.execution,
    targetThreadId: updated.targetThreadId,
    nextRunAt: updated.nextRunAt,
    clearScript: boolToInt(clearScript),
    updateScript: boolToInt(updateScript),
    scriptSource: stored.scriptSource ?? null,
    scriptAgents: stored.scriptAgentsJson ?? null,
    keepPauseAge: boolToInt(Boolean(args.keepPauseAge)),
    endSignIn: boolToInt(endSignIn),
    now: updated.updatedAt,
  });
  return updated;
}

export function setAutomationEnabled(
  db: Db,
  args: {
    projectId: string;
    automationId: string;
    enabled: boolean;
    nextRunAt: number | null;
    lastError?: string | null;
    pauseReason?: AutomationPauseReason | null;
    pauseMeta?: string | null;
    retryAt?: number | null;
    consecutiveFailures?: number;
  },
): AutomationRow | null {
  stmt(
    db,
    `UPDATE automations SET
       enabled = @enabled,
       next_run_at = @nextRunAt,
       pause_reason = @pauseReason,
       pause_meta = @pauseMeta,
       retry_at = @retryAt,
       last_error = CASE WHEN @hasLastError THEN @lastError ELSE last_error END,
       consecutive_failures = COALESCE(@consecutiveFailures, consecutive_failures),
       updated_at = @now
     WHERE id = @automationId AND project_id = @projectId`,
  ).run({
    automationId: args.automationId,
    projectId: args.projectId,
    enabled: boolToInt(args.enabled),
    nextRunAt: args.nextRunAt,
    pauseReason: args.pauseReason ?? null,
    pauseMeta: args.pauseMeta ?? null,
    retryAt: args.retryAt ?? null,
    hasLastError: args.lastError === undefined ? 0 : 1,
    lastError: args.lastError ?? null,
    consecutiveFailures: args.consecutiveFailures ?? null,
    now: Date.now(),
  });
  return getAutomationForProject(db, args);
}

export function deleteAutomation(
  db: Db,
  args: { projectId: string; automationId: string },
): boolean {
  const existing = getAutomationForProject(db, args);
  if (!existing) return false;
  pendingScriptsByDb.get(db)?.delete(args.automationId);
  db.transaction(() => {
    stmt(db, `DELETE FROM automation_runs WHERE automation_id = ?`).run(
      args.automationId,
    );
    stmt(db, `DELETE FROM automation_thread_marks WHERE automation_id = ?`).run(
      args.automationId,
    );
    stmt(
      db,
      `DELETE FROM automation_review_threads WHERE automation_id = ?`,
    ).run(args.automationId);
    stmt(db, `DELETE FROM automations WHERE id = ? AND project_id = ?`).run(
      args.automationId,
      args.projectId,
    );
  })();
  return true;
}

export interface PendingScriptTick {
  runId: string;
  automationId: string;
  scheduledFor: number;
  startedAt: number;
  nextRunAt: number;
  materialized: boolean;
}

const pendingScriptsByDb = new WeakMap<Db, Map<string, PendingScriptTick>>();

function pendingScripts(db: Db): Map<string, PendingScriptTick> {
  let map = pendingScriptsByDb.get(db);
  if (!map) {
    map = new Map();
    pendingScriptsByDb.set(db, map);
  }
  return map;
}

function findPendingByRunId(
  db: Db,
  runId: string,
): PendingScriptTick | undefined {
  const map = pendingScriptsByDb.get(db);
  if (!map) return undefined;
  for (const tick of map.values()) {
    if (tick.runId === runId) return tick;
  }
  return undefined;
}

function materializePending(
  db: Db,
  pending: PendingScriptTick,
): AutomationRunRow | null {
  if (pending.materialized) return getAutomationRun(db, pending.runId);
  return db.transaction(() => {
    if (!getAutomation(db, pending.automationId)) return null;
    stmt(
      db,
      `INSERT INTO automation_runs (
         id, automation_id, run_mode, thread_id, status, trigger, skip_reason,
         error, failure_kind, output, exit_code, idempotency_key,
         scheduled_for, started_at, finished_at
       ) VALUES (
         @id, @automationId, 'script', NULL, 'running', 'schedule', NULL,
         NULL, NULL, NULL, NULL, NULL,
         @scheduledFor, @startedAt, NULL
       )`,
    ).run({
      id: pending.runId,
      automationId: pending.automationId,
      scheduledFor: pending.scheduledFor,
      startedAt: pending.startedAt,
    });
    stmt(
      db,
      `UPDATE automations SET
         last_run_at = @startedAt,
         run_count = run_count + 1,
         last_run_status = 'running',
         updated_at = @startedAt
       WHERE id = @automationId`,
    ).run({ automationId: pending.automationId, startedAt: pending.startedAt });
    pending.materialized = true;
    return getAutomationRun(db, pending.runId);
  })();
}

/** Claims a repeating scheduled script tick in memory so quiet checks write no automation_runs row. */
export function claimAutomationScriptTick(
  db: Db,
  args: {
    automationId: string;
    expectedNextRunAt: number;
    newNextRunAt: number;
    now: number;
  },
): PendingScriptTick | null {
  const map = pendingScripts(db);
  if (map.has(args.automationId)) return null;
  const claimed = db.transaction(() => {
    if (getRunningAutomationRun(db, args.automationId)) return false;
    return (
      stmt(
        db,
        `UPDATE automations SET next_run_at = @newNextRunAt
          WHERE id = @automationId
            AND enabled = 1
            AND pause_reason IS NULL
            AND trigger_type IN ('schedule', 'interval')
            AND next_run_at = @expectedNextRunAt`,
      ).run({
        automationId: args.automationId,
        expectedNextRunAt: args.expectedNextRunAt,
        newNextRunAt: args.newNextRunAt,
      }).changes === 1
    );
  })();
  if (!claimed) return null;
  const tick: PendingScriptTick = {
    runId: createAutomationRunId(),
    automationId: args.automationId,
    scheduledFor: args.expectedNextRunAt,
    startedAt: args.now,
    nextRunAt: args.newNextRunAt,
    materialized: false,
  };
  map.set(args.automationId, tick);
  return tick;
}

/** Settles an in-memory scheduled script tick: quiet checks stay out of automation_runs; output, failure, or a linked thread persists the run. */
export function finishAutomationScriptTick(
  db: Db,
  args: {
    runId: string;
    status: "succeeded" | "failed" | "skipped";
    skipReason?: string | null;
    error?: string | null;
    failureKind?: AutomationFailureKind | null;
    output?: string | null;
    exitCode?: number | null;
    now: number;
  },
): { notify: boolean; nextRunAt: number | null } {
  const pending = findPendingByRunId(db, args.runId);
  if (pending) pendingScriptsByDb.get(db)?.delete(pending.automationId);
  if (!pending || !db.open) {
    return { notify: false, nextRunAt: pending?.nextRunAt ?? null };
  }
  if (!pending.materialized && args.status === "skipped") {
    const existing = getAutomation(db, pending.automationId);
    if (!existing) return { notify: false, nextRunAt: pending.nextRunAt };
    const preservePause =
      !existing.enabled &&
      (existing.pauseReason === "archived" ||
        existing.pauseReason === "sign_in");
    const clearedFailure =
      existing.consecutiveFailures > 0 ||
      (!preservePause &&
        (existing.lastError !== null ||
          existing.pauseReason !== null ||
          existing.lastRunStatus === "failed"));
    stmt(
      db,
      `UPDATE automations SET
         last_run_at = @now,
         last_finished_at = @now,
         consecutive_failures = 0,
         last_run_status = CASE
           WHEN @preservePause = 0 AND last_run_status = 'failed' THEN 'skipped'
           ELSE last_run_status
         END,
         pause_reason = CASE WHEN @preservePause = 1 THEN pause_reason ELSE NULL END,
         pause_meta = CASE WHEN @preservePause = 1 THEN pause_meta ELSE NULL END,
         retry_at = CASE WHEN @preservePause = 1 THEN retry_at ELSE NULL END,
         last_error = CASE WHEN @preservePause = 1 THEN last_error ELSE NULL END,
         updated_at = CASE WHEN @clearedFailure = 1 THEN @now ELSE updated_at END
       WHERE id = @automationId`,
    ).run({
      automationId: pending.automationId,
      now: args.now,
      preservePause: boolToInt(preservePause),
      clearedFailure: boolToInt(clearedFailure),
    });
    return { notify: clearedFailure, nextRunAt: pending.nextRunAt };
  }
  db.transaction(() => {
    const run = materializePending(db, pending);
    if (!run) return;
    closeAutomationRun(db, {
      runId: run.id,
      status: args.status,
      skipReason: args.skipReason ?? null,
      error: args.error ?? null,
      failureKind: args.failureKind ?? null,
      output: args.output ?? null,
      exitCode: args.exitCode ?? null,
      now: args.now,
    });
  })();
  return { notify: true, nextRunAt: pending.nextRunAt };
}

export function listDueAutomations(
  db: Db,
  args: { now: number; limit: number; overdueBefore?: number },
): AutomationRow[] {
  if (args.limit <= 0) return [];
  const overdueBefore = args.overdueBefore ?? Number.MIN_SAFE_INTEGER;
  const pageSize = Math.max(args.limit, 100);
  const inFlight = pendingScriptsByDb.get(db);
  const query = stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS}
       FROM automations
      WHERE enabled = 1
        AND pause_reason IS NULL
        AND trigger_type IN ('schedule', 'interval', 'once')
        AND next_run_at IS NOT NULL
        AND next_run_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM automation_runs r
           WHERE r.automation_id = automations.id AND r.status = 'running'
        )
      ORDER BY trigger_type != 'once' AND MAX(next_run_at, COALESCE(last_finished_at, 0)) < ? ASC,
               priority ASC, next_run_at ASC, created_at ASC, id ASC
      LIMIT ? OFFSET ?`,
  );
  const due: AutomationRow[] = [];
  let offset = 0;
  while (due.length < args.limit) {
    const page = query
      .all(args.now, overdueBefore, pageSize, offset)
      .map(requiredAutomationRow);
    if (page.length === 0) break;
    offset += page.length;
    for (const row of page) {
      if (inFlight?.has(row.id)) continue;
      if (!("error" in decodeAutomationRow(row))) due.push(row);
      if (due.length === args.limit) return due;
    }
    if (page.length < pageSize) break;
  }
  return due;
}

type ClaimScheduledRunResult =
  | { advanced: false }
  | { advanced: true; automation: AutomationRow; run: AutomationRunRow };

export function getRunningAutomationRun(
  db: Db,
  automationId: string,
): AutomationRunRow | null {
  return optionalRunRow(
    stmt(
      db,
      `SELECT ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs
        WHERE automation_id = ? AND status = 'running'
        ORDER BY started_at DESC, id DESC
        LIMIT 1`,
    ).get(automationId),
  );
}

export function claimAutomationScheduledRun(
  db: Db,
  args: {
    automationId: string;
    expectedNextRunAt: number;
    newNextRunAt: number | null;
    now: number;
    skipReason?: string | null;
  },
): ClaimScheduledRunResult {
  return db.transaction((): ClaimScheduledRunResult => {
    const row = getAutomation(db, args.automationId);
    if (
      !row ||
      !row.enabled ||
      row.pauseReason !== null ||
      (row.triggerType !== "schedule" &&
        row.triggerType !== "interval" &&
        row.triggerType !== "once") ||
      row.nextRunAt !== args.expectedNextRunAt
    ) {
      return { advanced: false };
    }
    if (
      getRunningAutomationRun(db, args.automationId) ||
      pendingScriptsByDb.get(db)?.has(args.automationId)
    ) {
      return { advanced: false };
    }
    const skip = args.skipReason != null;
    const updated = stmt(
      db,
      `UPDATE automations SET
         enabled = @enabled,
         next_run_at = @newNextRunAt,
         last_run_at = @now,
         last_finished_at = CASE WHEN @skip = 1 THEN @now ELSE last_finished_at END,
         run_count = run_count + 1,
         consecutive_failures = CASE
           WHEN @skip = 1 THEN 0
           ELSE consecutive_failures
         END,
         last_run_status = @lastRunStatus,
         last_error = CASE WHEN @skip = 1 THEN NULL ELSE last_error END,
         updated_at = @now
       WHERE id = @automationId AND next_run_at = @expectedNextRunAt
       RETURNING ${AUTOMATION_COLUMNS}`,
    ).get({
      automationId: args.automationId,
      expectedNextRunAt: args.expectedNextRunAt,
      enabled: boolToInt(row.triggerType === "once" ? false : row.enabled),
      newNextRunAt: args.newNextRunAt,
      skip: boolToInt(skip),
      lastRunStatus: skip ? "skipped" : "running",
      now: args.now,
    });
    if (updated === undefined) return { advanced: false };
    const runId = createAutomationRunId();
    stmt(
      db,
      `INSERT INTO automation_runs (
         id, automation_id, run_mode, thread_id, status, trigger, skip_reason,
         error, failure_kind, output, exit_code, idempotency_key,
         scheduled_for, started_at, finished_at
       ) VALUES (
         @id, @automationId, @runMode, NULL, @status, 'schedule', @skipReason,
         NULL, NULL, NULL, NULL, NULL,
         @scheduledFor, @startedAt, @finishedAt
       )`,
    ).run({
      id: runId,
      automationId: args.automationId,
      runMode: row.runMode,
      status: skip ? "skipped" : "running",
      skipReason: args.skipReason ?? null,
      scheduledFor: args.expectedNextRunAt,
      startedAt: args.now,
      finishedAt: skip ? args.now : null,
    });
    const run = getAutomationRun(db, runId);
    if (!run) throw new Error("failed to create automation run");
    return { advanced: true, automation: requiredAutomationRow(updated), run };
  })();
}

function recordAutomationFailure(
  db: Db,
  args: {
    automationId: string;
    retrySchedule: boolean;
    error: string;
    failureKind: AutomationFailureKind | null;
    now: number;
    /** The loop's row, when the caller's transaction already read it. */
    automation?: AutomationRow | null;
  },
): { consecutiveFailures: number; paused: boolean; retryAt: number | null } {
  const automation =
    args.automation !== undefined
      ? args.automation
      : getAutomation(db, args.automationId);
  if (!automation) {
    return { consecutiveFailures: 0, paused: false, retryAt: null };
  }
  const consecutiveFailures =
    automation.consecutiveFailures + (args.failureKind === "refused" ? 0 : 1);
  const pauseRetry = pausedRetryAt(consecutiveFailures, args.now);
  // Our outage on a cron loop: stays on and waits as long as a pause would (ADR 0337), past 10 failures too, daily (#2965).
  // Webhook and once loops pause as before: their retries could replay a batch.
  const held =
    automation.enabled &&
    args.failureKind === "unavailable" &&
    (automation.triggerType === "schedule" ||
      automation.triggerType === "interval") &&
    consecutiveFailures >= AUTOMATION_MAX_CONSECUTIVE_FAILURES;
  // Turned off by hand while this run went on, it stays off: no pause_reason, so it never tries again on its own.
  const paused =
    automation.enabled &&
    !held &&
    consecutiveFailures >= AUTOMATION_MAX_CONSECUTIVE_FAILURES;

  let nextEnabled = automation.enabled;
  let nextPauseReason: AutomationPauseReason | null = automation.pauseReason;
  let nextPauseMeta: string | null = automation.pauseMeta;
  let nextRunAt: number | null = automation.nextRunAt;
  let retryAt: number | null = automation.retryAt;

  if (held) {
    nextEnabled = true;
    nextPauseReason = "outage";
    nextPauseMeta = null;
    nextRunAt = null;
    retryAt = pauseRetry ?? args.now + PAUSE_RETRY_MS.at(-1)!;
  } else if (paused) {
    nextEnabled = false;
    nextPauseReason = "failures";
    nextPauseMeta = null;
    nextRunAt = null;
    retryAt = pauseRetry;
  } else if (automation.enabled) {
    nextPauseReason = null;
    nextPauseMeta = null;
    retryAt = null;
    if (args.retrySchedule) {
      nextRunAt = args.now + automationRetryDelayMs(consecutiveFailures);
    }
  }

  const keepHoldError =
    !automation.enabled &&
    (automation.pauseReason === "archived" ||
      automation.pauseReason === "sign_in");

  stmt(
    db,
    `UPDATE automations SET
       enabled = @enabled,
       pause_reason = @pauseReason,
       pause_meta = @pauseMeta,
       retry_at = @retryAt,
       next_run_at = @nextRunAt,
       consecutive_failures = @consecutiveFailures,
       last_run_status = 'failed',
       last_finished_at = @now,
       last_error = CASE WHEN @keepHoldError = 1 THEN last_error ELSE @lastError END,
       updated_at = @now
     WHERE id = @automationId`,
  ).run({
    automationId: args.automationId,
    enabled: boolToInt(nextEnabled),
    pauseReason: nextPauseReason,
    pauseMeta: nextPauseMeta,
    retryAt,
    nextRunAt,
    consecutiveFailures,
    keepHoldError: boolToInt(keepHoldError),
    lastError: args.error,
    now: args.now,
  });
  return { consecutiveFailures, paused, retryAt };
}

export function closeAutomationRun(
  db: Db,
  args: {
    runId: string;
    status: "succeeded" | "failed" | "skipped";
    skipReason?: string | null;
    error?: string | null;
    failureKind?: AutomationFailureKind | null;
    output?: string | null;
    exitCode?: number | null;
    threadId?: string | null;
    /** A stopped or unreadable run says nothing about the loop's health. */
    keepFailureStreak?: boolean;
    /** The agent whose login failed this run (#609). */
    signIn?: string;
    now: number;
  },
): { run: AutomationRunRow; automationId: string } | null {
  return db.transaction(() => {
    const existing = getAutomationRun(db, args.runId);
    if (!existing || existing.status !== "running") return null;
    // A failed login of a repeating one-agent loop's own agent is skipped, never counted: a login can't fix itself in
    // minutes (#609). The loop's row, read once, decides it and settles the run.
    const loop =
      args.signIn === undefined
        ? undefined
        : getAutomation(db, existing.automationId);
    const signInHold =
      args.status === "failed" &&
      loop &&
      loop.triggerType !== "once" &&
      args.signIn !== undefined &&
      signInAgent(loop) === args.signIn
        ? { loop, providerId: args.signIn, error: args.error ?? "" }
        : null;
    if (signInHold)
      args = {
        ...args,
        status: "skipped",
        skipReason: `sign-in: ${signInHold.error}`,
        error: null,
        keepFailureStreak: true,
      };
    // Its agent reported it failed (#4299): its turn's end closes it failed, with no retry. A Stop still skips it.
    const reported =
      args.status === "succeeded" && existing.failureKind === "reported";
    if (reported)
      args = {
        ...args,
        status: "failed",
        error: existing.error,
        failureKind: "reported",
      };
    const settled = stmt(
      db,
      `UPDATE automation_runs SET
         status = @status,
         skip_reason = @skipReason,
         error = @error,
         failure_kind = @failureKind,
         output = @output,
         exit_code = @exitCode,
         thread_id = CASE WHEN @hasThreadId THEN @threadId ELSE thread_id END,
         finished_at = @now
       WHERE id = @runId AND status = 'running'`,
    ).run({
      runId: args.runId,
      status: args.status,
      skipReason: args.skipReason ?? null,
      error: args.error ?? null,
      failureKind: args.failureKind ?? null,
      output: args.output ?? null,
      exitCode: args.exitCode ?? null,
      hasThreadId: args.threadId === undefined ? 0 : 1,
      threadId: args.threadId ?? null,
      now: args.now,
    });
    if (settled.changes !== 1) return null;
    if (args.status === "failed") {
      recordAutomationFailure(db, {
        automationId: existing.automationId,
        retrySchedule: existing.trigger === "schedule" && !reported,
        error: args.error ?? "Automation run failed",
        failureKind: args.failureKind ?? null,
        now: args.now,
        ...(loop === undefined ? {} : { automation: loop }),
      });
      if (args.threadId !== undefined && args.threadId !== null) {
        stmt(
          db,
          `UPDATE automations SET last_run_thread_id = ? WHERE id = ?`,
        ).run(args.threadId, existing.automationId);
      }
    } else {
      const automation =
        loop === undefined ? getAutomation(db, existing.automationId) : loop;
      const preserveOutage =
        Boolean(args.keepFailureStreak) &&
        automation?.enabled === true &&
        automation.pauseReason === "outage";
      let restoredNextRunAt: number | null = null;
      if (
        !preserveOutage &&
        automation?.enabled === true &&
        automation.pauseReason === "outage" &&
        automation.nextRunAt === null
      ) {
        try {
          const trigger = parseAutomationTrigger(automation.triggerConfig);
          restoredNextRunAt =
            computeNextRecurringTime(trigger, args.now) ?? automation.retryAt;
        } catch {
          restoredNextRunAt = automation.retryAt;
        }
      }
      // A run that ends the failure streak cancels a waiting failure retry: the loop goes back to its schedule (#3793).
      const retrySlot =
        automation && !args.keepFailureStreak && existing.trigger !== "schedule"
          ? pendingRetrySlot(db, automation, args.now)
          : null;
      // A Run now on a recurring loop its failures paused leaves the pause, its retry and its count as they were (#4147).
      // A one-time loop has no later slot, so its success clears them as before: no retry runs it again.
      const keepFailurePause =
        automation?.enabled === false &&
        automation.pauseReason === "failures" &&
        automation.triggerType !== "once";
      stmt(
        db,
        `UPDATE automations SET
           consecutive_failures = CASE WHEN @keep OR @keepFailurePause THEN consecutive_failures ELSE 0 END,
           last_run_status = @status,
           last_finished_at = @now,
           last_run_thread_id = CASE
             WHEN @threadId IS NOT NULL THEN @threadId
             ELSE last_run_thread_id
           END,
           next_run_at = COALESCE(@retrySlot, next_run_at, @restoredNextRunAt),
           pause_reason = CASE
             WHEN (enabled = 0 AND pause_reason IN ('archived', 'sign_in'))
               OR @preserveOutage = 1 OR @keepFailurePause = 1
             THEN pause_reason
             ELSE NULL
           END,
           pause_meta = CASE
             WHEN (enabled = 0 AND pause_reason IN ('archived', 'sign_in'))
               OR @preserveOutage = 1 OR @keepFailurePause = 1
             THEN pause_meta
             ELSE NULL
           END,
           retry_at = CASE
             WHEN (enabled = 0 AND pause_reason IN ('archived', 'sign_in'))
               OR @preserveOutage = 1 OR @keepFailurePause = 1
             THEN retry_at
             ELSE NULL
           END,
           last_error = CASE
             WHEN (enabled = 0 AND pause_reason IN ('archived', 'sign_in'))
               OR @preserveOutage = 1 OR @keepFailurePause = 1
             THEN last_error
             ELSE NULL
           END,
           updated_at = CASE WHEN @keepFailurePause THEN updated_at ELSE @now END
         WHERE id = @automationId`,
      ).run({
        automationId: existing.automationId,
        status: args.status,
        threadId: args.threadId ?? null,
        restoredNextRunAt,
        retrySlot,
        preserveOutage: boolToInt(preserveOutage),
        keep: args.keepFailureStreak ? 1 : 0,
        keepFailurePause: boolToInt(keepFailurePause),
        now: args.now,
      });
    }
    // The loop turns off with pause_reason = 'sign_in' until a turn of that agent works here. Off by hand, it stays off.
    if (
      signInHold &&
      (signInHold.loop.enabled || signInHold.loop.pauseReason === "sign_in")
    ) {
      const name =
        cloudLoginName(signInHold.providerId as CloudLoginProvider) ??
        SIGN_IN_NAMES[signInHold.providerId] ??
        signInHold.providerId;
      stmt(
        db,
        `UPDATE automations SET
           enabled = 0,
           next_run_at = NULL,
           pause_reason = 'sign_in',
           pause_meta = @providerId,
           retry_at = NULL,
           last_error = @error,
           updated_at = @now
         WHERE id = @id`,
      ).run({
        id: signInHold.loop.id,
        providerId: signInHold.providerId,
        error: `Sign in to ${name} again. ${signInHold.error}`,
        now: args.now,
      });
      noSignInHolds.delete(db);
    }
    const run = getAutomationRun(db, args.runId);
    if (!run) return null;
    return { run, automationId: run.automationId };
  })();
}

/** The agent whose failed login holds this loop: its own, when it runs one agent (#609). Agents that take turns, and
 *  scripts, have none. */
export function signInAgent(
  loop: Pick<AutomationRow, "execution">,
): string | null {
  const execution = parseRepairableAutomationExecution(loop.execution);
  return execution.mode === "agent" && (execution.agents?.length ?? 0) <= 1
    ? execution.providerId
    : null;
}

/** A failed run whose agent couldn't sign in: closeAutomationRun's sign-in hold decides whether it counts (#609). */
export function closeRunForSignIn(
  db: Db,
  args: {
    runId: string;
    threadId: string;
    providerId: string;
    error: string;
    now: number;
  },
): { run: AutomationRunRow; automationId: string } | null {
  const { providerId, ...run } = args;
  return closeAutomationRun(db, {
    ...run,
    status: "failed",
    signIn: providerId,
  });
}

// Agents a loop can wait to sign in that have no Cloud login name (#609).
const SIGN_IN_NAMES: Record<string, string> = { pi: "Pi", "acp-grok": "Grok" };

// Databases known to hold no loop for sign-in, so a turn's end reads nothing (#609). A new hold drops its database.
const noSignInHolds = new WeakSet<Db>();

/** A Local turn of this agent worked, so its login does: loops waiting for it go on from their next slot. */
export function releaseSignInHolds(
  db: Db,
  providerId: string,
  now: number,
): string[] {
  if (noSignInHolds.has(db)) return [];
  const holds = stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS}
       FROM automations
      WHERE enabled = 0 AND pause_reason = 'sign_in'`,
  )
    .all()
    .map(requiredAutomationRow);
  const rows = holds.filter((row) => row.pauseMeta === providerId);
  if (rows.length === holds.length) noSignInHolds.add(db);
  for (const row of rows) {
    const trigger = parseAutomationTrigger(row.triggerConfig);
    stmt(
      db,
      `UPDATE automations SET
         enabled = @enabled,
         next_run_at = @next,
         pause_reason = NULL,
         pause_meta = NULL,
         retry_at = NULL,
         last_error = NULL,
         updated_at = @now
       WHERE id = @id`,
    ).run({
      id: row.id,
      enabled: boolToInt(trigger.triggerType !== "once"),
      next: computeNextRecurringTime(trigger, now),
      now,
    });
  }
  return [...new Set(rows.map((row) => row.projectId))];
}

/** Sooner than provider-retry resumes the stopped thread (15 seconds after a reset), so the rerun's Stop cancels that. */
const LIMIT_RERUN_MS = 10_000;

/** Runs a loop again right after a plan limit stopped its run, unless it has run since or runs sooner anyway. */
export function runAgainSoon(
  db: Db,
  automationId: string,
  stoppedAt: number,
): void {
  stmt(
    db,
    `UPDATE automations SET next_run_at = MIN(next_run_at, @at)
     WHERE id = @automationId AND enabled = 1 AND next_run_at IS NOT NULL
       AND last_run_status = 'skipped' AND last_finished_at = @stoppedAt`,
  ).run({
    automationId,
    at: stoppedAt + LIMIT_RERUN_MS,
    stoppedAt,
  });
}

/** The loop's next slot when next_run_at is still the retry its last scheduled run set as it failed (#3793): the slot
 *  that run's claim had set, or the first after `now` once that one passed. Null otherwise, such as for a --next time. */
function pendingRetrySlot(
  db: Db,
  automation: AutomationRow,
  now: number,
): number | null {
  if (
    !automation.enabled ||
    automation.pauseReason !== null ||
    automation.nextRunAt === null ||
    (automation.triggerType !== "schedule" &&
      automation.triggerType !== "interval")
  )
    return null;
  const run = optionalRunRow(
    stmt(
      db,
      `SELECT ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs
        WHERE automation_id = ? AND trigger = 'schedule'
        ORDER BY started_at DESC, id DESC
        LIMIT 1`,
    ).get(automation.id),
  );
  if (run?.status !== "failed" || run.finishedAt === null) return null;
  const failedAt = run.finishedAt;
  if (
    !AUTOMATION_RETRY_DELAYS_MS.some(
      (delay) => failedAt + delay === automation.nextRunAt,
    )
  )
    return null;
  try {
    const trigger = parseAutomationTrigger(automation.triggerConfig);
    const slot = computeNextRecurringTime(trigger, run.startedAt);
    const next = computeNextRecurringTime(trigger, now);
    return slot === null || next === null ? null : Math.max(slot, next);
  } catch {
    return null;
  }
}

/** A failed scheduled run whose thread came back and did its work (#1443) counts as succeeded, and its waiting retry
 *  moves to the loop's next slot, so the slot never runs twice. */
export function recoverableRun(
  db: Db,
  runId: string,
): { automationId: string; slot: number } | null {
  const run = getAutomationRun(db, runId);
  const automation = run && getAutomation(db, run.automationId);
  const pendingAt =
    automation && automation.enabled
      ? (automation.nextRunAt ??
        (automation.pauseReason === "outage" ? automation.retryAt : null))
      : null;
  if (
    !run ||
    !automation?.enabled ||
    pendingAt === null ||
    run.status !== "failed" ||
    run.runMode !== "agent" ||
    run.trigger !== "schedule" ||
    listAutomationRuns(db, { automationId: run.automationId, limit: 1 })[0]
      ?.id !== run.id
  )
    return null;
  const trigger = parseAutomationTrigger(automation.triggerConfig);
  const slot = computeNextRecurringTime(trigger, run.startedAt);
  if (slot === null) return null;
  return pendingAt < slot ? { automationId: automation.id, slot } : null;
}

/** Recovers a failed agent run, the loop's latest, whose thread came back and did its work. Only a waiting retry
 *  before its slot (see recoverableRun) moves; any other run, such as a Run now whose thread start failed but whose
 *  thread still ran, just counts as succeeded (#4020). A paused or held loop keeps its state. True when recovered. */
export function recoverFailedRun(
  db: Db,
  runId: string,
  now: number,
  opts: { onlyRetry?: boolean; keepNext?: boolean } = {},
): boolean {
  return db.transaction(() => {
    const run = getAutomationRun(db, runId);
    if (
      run?.status !== "failed" ||
      run.runMode !== "agent" ||
      run.trigger === "webhook" ||
      listAutomationRuns(db, { automationId: run.automationId, limit: 1 })[0]
        ?.id !== run.id
    )
      return false;
    // keepNext: the report set the next run (--next or backoff), so only the run's status changes.
    const recoverable = opts.keepNext ? null : recoverableRun(db, runId);
    // The scheduler's recovery, which saw no report, only recovers a run with a retry still waiting.
    if (opts.onlyRetry && !recoverable) return false;
    stmt(
      db,
      `UPDATE automation_runs SET status = 'succeeded', error = NULL, failure_kind = NULL WHERE id = ?`,
    ).run(runId);
    if (!recoverable) {
      const automation = getAutomation(db, run.automationId);
      // A Run now that worked cancels an older scheduled run's waiting failure retry, as closeAutomationRun does.
      const retrySlot =
        automation && !opts.keepNext && run.trigger !== "schedule"
          ? pendingRetrySlot(db, automation, now)
          : null;
      stmt(
        db,
        `UPDATE automations SET
           consecutive_failures = 0,
           last_run_status = 'succeeded',
           last_error = NULL,
           next_run_at = COALESCE(@retrySlot, next_run_at),
           updated_at = @now
         WHERE id = @id AND pause_reason IS NULL`,
      ).run({ id: run.automationId, retrySlot, now });
      return true;
    }
    stmt(
      db,
      `UPDATE automations SET
         next_run_at = @slot,
         consecutive_failures = 0,
         last_run_status = 'succeeded',
         pause_reason = NULL,
         pause_meta = NULL,
         retry_at = NULL,
         last_error = NULL,
         updated_at = @now
       WHERE id = @id`,
    ).run({ id: recoverable.automationId, slot: recoverable.slot, now });
    return true;
  })();
}

/** A running run's `loop report` (#4299): `failed` tags it, so its turn's end closes it failed; another outcome clears
 *  that tag. */
export function markRunReport(
  db: Db,
  runId: string,
  failure: string | null,
): void {
  stmt(
    db,
    `UPDATE automation_runs SET failure_kind = @kind, error = @failure
      WHERE id = @runId AND status = 'running' AND (@kind IS NOT NULL OR failure_kind = 'reported')`,
  ).run({ runId, failure, kind: failure === null ? null : "reported" });
}

/** A skipped agent run whose thread came back and reported takes the report's outcome (#2763). As the loop's latest
 *  run, a failed one counts toward the pause, with no retry: its slot ran (#4299). */
export function settleSkippedRun(
  db: Db,
  run: AutomationRunRow,
  outcome: { status: "succeeded" } | { status: "failed"; error: string },
  now: number,
): boolean {
  if (run.runMode !== "agent") return false;
  return db.transaction(() => {
    const settled = stmt(
      db,
      `UPDATE automation_runs SET status = @status, skip_reason = NULL, error = @error, failure_kind = @kind
        WHERE id = @id AND status = 'skipped'`,
    ).run({
      status: outcome.status,
      error: outcome.status === "failed" ? outcome.error : null,
      kind: outcome.status === "failed" ? "reported" : null,
      id: run.id,
    });
    if (settled.changes !== 1) return false;
    if (
      listAutomationRuns(db, { automationId: run.automationId, limit: 1 })[0]
        ?.id !== run.id
    )
      return true;
    if (outcome.status === "failed")
      recordAutomationFailure(db, {
        automationId: run.automationId,
        retrySchedule: false,
        error: outcome.error,
        failureKind: "reported",
        now,
      });
    else
      stmt(db, `UPDATE automations SET last_run_status = ? WHERE id = ?`).run(
        outcome.status,
        run.automationId,
      );
    return true;
  })();
}

export function createManualRun(
  db: Db,
  args: {
    automationId: string;
    runMode: AutomationRunMode;
    idempotencyKey?: string | null;
    trigger?: Exclude<AutomationRunTrigger, "schedule">;
    now: number;
  },
): { run: AutomationRunRow; deduped: boolean } {
  return db.transaction(() => {
    if (args.idempotencyKey) {
      const existing = optionalRunRow(
        stmt(
          db,
          `SELECT ${AUTOMATION_RUN_COLUMNS}
             FROM automation_runs
            WHERE automation_id = ? AND idempotency_key = ?`,
        ).get(args.automationId, args.idempotencyKey),
      );
      if (existing) return { run: existing, deduped: true };
    }
    const running = getRunningAutomationRun(db, args.automationId);
    if (running) return { run: running, deduped: true };
    const pending = pendingScriptsByDb.get(db)?.get(args.automationId);
    if (pending) {
      const materialized = materializePending(db, pending);
      if (materialized) return { run: materialized, deduped: true };
    }
    const runId = createAutomationRunId();
    stmt(
      db,
      `INSERT INTO automation_runs (
         id, automation_id, run_mode, thread_id, status, trigger, skip_reason,
         error, failure_kind, output, exit_code, idempotency_key,
         scheduled_for, started_at, finished_at
       ) VALUES (
         @id, @automationId, @runMode, NULL, 'running', @trigger, NULL,
         NULL, NULL, NULL, NULL, @idempotencyKey,
         @now, @now, NULL
       )`,
    ).run({
      id: runId,
      automationId: args.automationId,
      runMode: args.runMode,
      trigger: args.trigger ?? "manual",
      idempotencyKey: args.idempotencyKey ?? null,
      now: args.now,
    });
    if (args.trigger === "webhook") {
      stmt(
        db,
        `UPDATE automations SET last_run_at = @now, run_count = run_count + 1 WHERE id = @automationId`,
      ).run({ automationId: args.automationId, now: args.now });
    }
    const run = getAutomationRun(db, runId);
    if (!run) throw new Error("failed to create manual run");
    return { run, deduped: false };
  })();
}

/** Every attempt at one webhook batch: its runs keyed `key`, `key:2`, `key:3`, ... */
export function listWebhookAttempts(
  db: Db,
  automationId: string,
  key: string,
): AutomationRunRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_RUN_COLUMNS}
       FROM automation_runs
      WHERE automation_id = ?
        AND (idempotency_key = ? OR idempotency_key GLOB ? || ':*')
      ORDER BY started_at`,
  )
    .all(automationId, key, key)
    .map(requiredRunRow);
}

export function getAutomationRun(db: Db, id: string): AutomationRunRow | null {
  return optionalRunRow(
    stmt(
      db,
      `SELECT ${AUTOMATION_RUN_COLUMNS} FROM automation_runs WHERE id = ?`,
    ).get(id),
  );
}

export function setAutomationRunThread(
  db: Db,
  args: { runId: string; threadId: string },
): AutomationRunRow | null {
  stmt(db, `UPDATE automation_runs SET thread_id = ? WHERE id = ?`).run(
    args.threadId,
    args.runId,
  );
  return getAutomationRun(db, args.runId);
}

export function setAutomationRunSentId(
  db: Db,
  runId: string,
  sentId: string,
): void {
  stmt(db, `UPDATE automation_runs SET sent_id = ? WHERE id = ?`).run(
    sentId,
    runId,
  );
}

/** The thread's one run whose message Core took under one of these IDs; none or several stay unreported (#1100). */
export function getSentRun(
  db: Db,
  threadId: string,
  ids: string[],
): AutomationRunRow | null {
  const rows = stmt(
    db,
    `SELECT ${AUTOMATION_RUN_COLUMNS} FROM automation_runs
      WHERE thread_id = ? AND sent_id IN (SELECT value FROM json_each(?))`,
  ).all(threadId, JSON.stringify(ids));
  return rows.length === 1 ? requiredRunRow(rows[0]) : null;
}

export function markAutomationThread(
  db: Db,
  args: { threadId: string; automationId: string; runId: string; now: number },
): void {
  stmt(
    db,
    `INSERT OR REPLACE INTO automation_thread_marks (
       thread_id, automation_id, run_id, created_at
     ) VALUES (?, ?, ?, ?)`,
  ).run(args.threadId, args.automationId, args.runId, args.now);
}

export function isAutomationSpawnedThread(db: Db, threadId: string): boolean {
  return (
    stmt(
      db,
      `SELECT m.thread_id FROM automation_thread_marks m
        WHERE m.thread_id = ? AND NOT EXISTS (
          SELECT 1 FROM automations a
           WHERE a.id = m.automation_id AND a.target_thread_id = m.thread_id
        ) LIMIT 1`,
    ).get(threadId) !== undefined
  );
}

/** Whether any loop or wake event targets this thread (`target_thread_id`). */
export function hasTargetAutomation(db: Db, threadId: string): boolean {
  return (
    stmt(
      db,
      `SELECT 1 FROM automations WHERE target_thread_id = ? LIMIT 1`,
    ).get(threadId) !== undefined
  );
}

/** Points every loop and wake event of thread `from` at `to`, and returns their projects. */
export function retargetAutomations(db: Db, from: string, to: string): string[] {
  return stmt(
    db,
    `UPDATE automations SET target_thread_id = @to, updated_at = @now,
       execution = json_set(execution, '$.targetThreadId', @to)
      WHERE target_thread_id = @from RETURNING project_id`,
  )
    .pluck()
    .all({ from, to, now: Date.now() }) as string[];
}

/** How many wake events a thread set for itself have not fired yet. */
export function countWaitingWakes(db: Db, threadId: string): number {
  const row = stmt(
    db,
    `SELECT COUNT(*) AS waiting FROM automations
      WHERE enabled = 1 AND trigger_type = 'once'
        AND target_thread_id = ? AND created_by_thread_id = ?`,
  ).get(threadId, threadId) as { waiting: number };
  return row.waiting;
}

/** A thread's wake events still waiting, soonest first. */
export function listWaitingWakes(db: Db, threadId: string): AutomationRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS} FROM automations
      WHERE target_thread_id = ? AND enabled = 1 ORDER BY next_run_at`,
  )
    .all(threadId)
    .map(requiredAutomationRow)
    .filter(isWakeEvent);
}

/** The same wake event still waiting: on, for the same thread, with everything `createAutomation`
 *  would store for `input` the same (#3497). */
export function findWaitingWake(
  db: Db,
  input: CreateAutomationInput,
): AutomationRow | null {
  const { trigger, execution } = input;
  if (
    !input.enabled ||
    trigger.triggerType !== "once" ||
    execution.mode !== "agent" ||
    execution.targetThreadId === undefined
  ) {
    return null;
  }
  return optionalAutomationRow(
    stmt(
      db,
      `SELECT ${AUTOMATION_COLUMNS} FROM automations
        WHERE target_thread_id = @threadId AND project_id = @projectId AND name = @name
          AND enabled = 1 AND trigger_type = 'once' AND trigger_config = @triggerConfig
          AND run_mode = @runMode AND execution = @execution AND script_source IS NULL
          AND priority = @priority AND origin = @origin AND created_by_thread_id IS @createdByThreadId
        LIMIT 1`,
    ).get({
      threadId: execution.targetThreadId,
      projectId: input.projectId,
      name: input.name,
      triggerConfig: serializeTrigger(trigger),
      runMode: input.runMode,
      execution: splitExecutionForStorage(execution).executionJson,
      priority: input.priority ?? DEFAULT_LOOP_PRIORITY,
      origin: input.origin,
      createdByThreadId: input.createdByThreadId,
    }),
  );
}

/** One-time loops whose run succeeded before `before`: timers and reminders that did their job (#3004). */
const FINISHED_ONCE = `trigger_type = 'once' AND enabled = 0
  AND last_run_status = 'succeeded' AND last_run_at < @before
  AND CASE WHEN json_valid(trigger_config) THEN json_extract(trigger_config, '$.runAt') <= last_run_at END`;

export function listFinishedOnceAutomations(
  db: Db,
  before: number,
): { projectId: string; automationId: string }[] {
  return stmt(
    db,
    `SELECT project_id AS projectId, id AS automationId FROM automations WHERE ${FINISHED_ONCE}`,
  ).all({ before }) as { projectId: string; automationId: string }[];
}

/** Deletes one and its rows in one transaction, each statement checking it again. True when deleted. */
export function deleteFinishedOnceAutomation(
  db: Db,
  args: { automationId: string; before: number },
): boolean {
  const params = { automationId: args.automationId, before: args.before };
  return db.transaction(() => {
    for (const table of [
      "automation_runs",
      "automation_thread_marks",
      "automation_review_threads",
    ])
      stmt(
        db,
        `DELETE FROM ${table} WHERE automation_id IN (SELECT id FROM automations WHERE id = @automationId AND ${FINISHED_ONCE})`,
      ).run(params);
    return (
      stmt(
        db,
        `DELETE FROM automations WHERE id = @automationId AND ${FINISHED_ONCE}`,
      ).run(params).changes === 1
    );
  })();
}

/** Bounds `automation_runs` growth without losing 7-day Review, usage, or webhook history:
 *  keeps running rows, all meaningful runs from the last 7 days, the newest 100 meaningful runs per loop
 *  (up to 200 within 30 days), and caps silent threadless skipped ticks at 50 per loop. */
export function pruneAutomationRuns(
  db: Db,
  now: number,
  options?: {
    keepMin?: number;
    keepMax?: number;
    keepSkipped?: number;
    retentionMs?: number;
    protectMs?: number;
  },
): number {
  const keepMin = options?.keepMin ?? RUNS_KEEP_MIN_PER_LOOP;
  const keepMax = options?.keepMax ?? RUNS_KEEP_MAX_PER_LOOP;
  const keepSkipped = options?.keepSkipped ?? RUNS_KEEP_SKIPPED_PER_LOOP;
  const olderThan = now - (options?.retentionMs ?? RUNS_RETENTION_MS);
  const protectSince = now - (options?.protectMs ?? REVIEW_PROTECT_MS);
  return stmt(
    db,
    `DELETE FROM automation_runs
      WHERE status != 'running'
        AND id IN (
          SELECT id FROM (
            SELECT id, started_at,
                   CASE
                     WHEN status = 'skipped' AND thread_id IS NULL AND trigger != 'webhook' THEN 1
                     ELSE 0
                   END AS silent_skip,
                   ROW_NUMBER() OVER (
                     PARTITION BY automation_id,
                                  CASE
                                    WHEN status = 'skipped' AND thread_id IS NULL AND trigger != 'webhook' THEN 1
                                    ELSE 0
                                  END
                     ORDER BY started_at DESC, id DESC
                   ) AS rn
              FROM automation_runs
             WHERE status != 'running'
          )
          WHERE (silent_skip = 1 AND rn > @keepSkipped)
             OR (
               silent_skip = 0
               AND started_at < @protectSince
               AND (rn > @keepMax OR (rn > @keepMin AND started_at < @olderThan))
             )
        )`,
  ).run({ keepMin, keepMax, keepSkipped, olderThan, protectSince }).changes;
}

export function listRunningAutomationRuns(db: Db): AutomationRunRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_RUN_COLUMNS}
       FROM automation_runs
      WHERE status = 'running'
      ORDER BY started_at ASC, id ASC`,
  ).all() as AutomationRunRow[];
}

export function listRunningAutomationRunsByThread(
  db: Db,
  threadId: string,
): AutomationRunRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_RUN_COLUMNS}
       FROM automation_runs
      WHERE thread_id = ? AND status = 'running'
      ORDER BY started_at DESC, id DESC`,
  ).all(threadId) as AutomationRunRow[];
}

/** The run a thread's `loop report` is for (ADR 0298). */
export function getThreadReportRun(
  db: Db,
  threadId: string,
): AutomationRunRow | null {
  return optionalRunRow(
    stmt(
      db,
      `SELECT ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs r
        WHERE (r.thread_id = @threadId AND r.status = 'running')
           OR (r.id IN (
                 SELECT run_id FROM automation_thread_marks WHERE thread_id = @threadId
                 UNION ALL
                 SELECT run_id FROM automation_review_threads WHERE thread_id = @threadId)
               AND NOT EXISTS (
                 SELECT 1 FROM automation_runs o WHERE o.thread_id = @threadId AND o.id <> r.id)
               AND NOT EXISTS (SELECT 1 FROM automations a WHERE a.target_thread_id = @threadId))
        ORDER BY r.status = 'running' DESC,
                 EXISTS (SELECT 1 FROM automations a WHERE a.id = r.automation_id AND a.trigger_type = 'once'),
                 r.started_at DESC, r.id DESC
        LIMIT 1`,
    ).get({ threadId }),
  );
}

/** The loop run that started this thread, which a wake event there continues: the wake has no report of its own. */
export function getStartingRun(db: Db, threadId: string): AutomationRunRow | null {
  return optionalRunRow(
    stmt(
      db,
      `SELECT ${AUTOMATION_RUN_COLUMNS} FROM automation_runs
        WHERE id = (SELECT run_id FROM automation_thread_marks WHERE thread_id = ?)`,
    ).get(threadId),
  );
}

export function listAutomationRuns(
  db: Db,
  args: {
    automationId: string;
    limit: number;
    cursor?: { startedAt: number; id: string } | null;
    unskipped?: boolean;
  },
): AutomationRunRow[] {
  const rows = args.cursor
    ? stmt(
        db,
        `SELECT ${AUTOMATION_RUN_COLUMNS}
           FROM automation_runs
          WHERE automation_id = ?${args.unskipped ? " AND status != 'skipped'" : ""}
            AND (started_at < ? OR (started_at = ? AND id < ?))
          ORDER BY started_at DESC, id DESC
          LIMIT ?`,
      ).all(
        args.automationId,
        args.cursor.startedAt,
        args.cursor.startedAt,
        args.cursor.id,
        args.limit,
      )
    : stmt(
        db,
        `SELECT ${AUTOMATION_RUN_COLUMNS}
           FROM automation_runs
          WHERE automation_id = ?${args.unskipped ? " AND status != 'skipped'" : ""}
          ORDER BY started_at DESC, id DESC
          LIMIT ?`,
      ).all(args.automationId, args.limit);
  return rows.map(requiredRunRow);
}

export function pauseAutomationsForThread(
  db: Db,
  args: {
    threadId: string;
    reason: "archived" | "thread_deleted";
    now: number;
    lastError?: string;
    alsoId?: string;
  },
): AutomationRow[] {
  const lastError =
    args.lastError ??
    (args.reason === "archived" ? THREAD_ARCHIVED_ERROR : THREAD_DELETED_ERROR);
  const params = {
    threadId: args.threadId,
    reason: args.reason,
    now: args.now,
    lastError,
    alsoId: args.alsoId ?? null,
  };
  // A deleted thread also ends a wait for sign-in, so signing in later can't wake a loop with no thread (#609).
  stmt(
    db,
    `UPDATE automations SET
       enabled = 0,
       next_run_at = NULL,
       pause_reason = @reason,
       pause_meta = NULL,
       retry_at = NULL,
       last_error = @lastError,
       updated_at = @now
     WHERE target_thread_id = @threadId
       AND (enabled = 1 OR id = @alsoId OR pause_reason = 'archived'
         OR (@reason = 'thread_deleted' AND pause_reason = 'sign_in'))
       AND (@reason != 'archived' OR id = @alsoId OR NOT EXISTS (
         SELECT 1 FROM automation_runs r
          WHERE r.automation_id = automations.id AND r.status = 'running'
       ))`,
  ).run(params);
  return listThreadAutomationsPausedForReason(db, {
    threadId: args.threadId,
    reason: args.reason,
  });
}

export function listThreadAutomationsPausedForReason(
  db: Db,
  args: { threadId: string; reason: AutomationPauseReason },
): AutomationRow[] {
  return stmt(
    db,
    `SELECT ${AUTOMATION_COLUMNS}
       FROM automations
      WHERE target_thread_id = @threadId AND enabled = 0 AND pause_reason = @reason
      ORDER BY updated_at DESC`,
  )
    .all(args)
    .map(requiredAutomationRow);
}

export function listArchivePausedThreadIds(db: Db): string[] {
  return (
    stmt(
      db,
      `SELECT DISTINCT target_thread_id AS threadId FROM automations
        WHERE enabled = 0 AND pause_reason = 'archived' AND target_thread_id IS NOT NULL`,
    ).all() as { threadId: string }[]
  ).map((row) => row.threadId);
}

export interface ReviewRunRow extends AutomationRunRow {
  name: string;
  projectId: string;
  targetThreadId: string | null;
}

export function listReviewRuns(
  db: Db,
  args: { since: number; limit: number },
): ReviewRunRow[] {
  return stmt(
    db,
    `SELECT r.id, r.automation_id AS automationId, r.run_mode AS runMode,
       r.thread_id AS threadId, r.status, r.trigger, r.skip_reason AS skipReason,
       r.error, r.failure_kind AS failureKind, r.output, r.exit_code AS exitCode,
       r.idempotency_key AS idempotencyKey, r.scheduled_for AS scheduledFor,
       r.started_at AS startedAt, r.finished_at AS finishedAt, r.sent_id AS sentId,
       a.name, a.project_id AS projectId, a.target_thread_id AS targetThreadId
     FROM automation_runs r JOIN automations a ON a.id = r.automation_id
     WHERE r.started_at >= ? AND r.status != 'skipped'
       AND NOT (a.trigger_type = 'once' AND a.run_mode = 'agent' AND a.target_thread_id IS NOT NULL)
     ORDER BY r.started_at DESC, r.id DESC
     LIMIT ?`,
  ).all(args.since, args.limit) as ReviewRunRow[];
}

export interface ReviewThreadRow {
  threadId: string;
  automationId: string | null;
  runId: string | null;
  loopName: string;
  createdAt: number;
}

export function listReviewThreads(
  db: Db,
  args: { since: number; limit: number },
): ReviewThreadRow[] {
  return stmt(
    db,
    `SELECT thread_id AS threadId, automation_id AS automationId,
       run_id AS runId, loop_name AS loopName, created_at AS createdAt
     FROM automation_review_threads
     WHERE created_at >= ?
     ORDER BY created_at DESC
     LIMIT ?`,
  ).all(args.since, args.limit) as ReviewThreadRow[];
}

export function isReviewThread(db: Db, threadId: string): boolean {
  return (
    stmt(
      db,
      `SELECT 1 FROM automation_review_threads WHERE thread_id = ?
       UNION ALL SELECT 1 FROM automation_runs WHERE thread_id = ?
       LIMIT 1`,
    ).get(threadId, threadId) !== undefined
  );
}

export function addReviewThread(db: Db, row: ReviewThreadRow): boolean {
  stmt(db, `DELETE FROM automation_review_threads WHERE created_at < ?`).run(
    row.createdAt - REVIEW_RETENTION_MS,
  );
  return (
    stmt(
      db,
      `INSERT OR IGNORE INTO automation_review_threads (
         thread_id, automation_id, run_id, loop_name, created_at
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      row.threadId,
      row.automationId,
      row.runId,
      row.loopName,
      row.createdAt,
    ).changes === 1
  );
}

export function linkRunThread(
  db: Db,
  args: { runId: string; threadId: string; now: number },
): AutomationRow | null {
  const pending = findPendingByRunId(db, args.runId);
  const run =
    getAutomationRun(db, args.runId) ??
    (pending ? materializePending(db, pending) : null);
  if (!run || run.status !== "running" || run.threadId === args.threadId) {
    return null;
  }
  const automation = getAutomation(db, run.automationId);
  if (!automation) return null;
  addReviewThread(db, {
    threadId: args.threadId,
    automationId: automation.id,
    runId: run.id,
    loopName: automation.name,
    createdAt: args.now,
  });
  return automation;
}

export function listReviewedAt(db: Db): Map<string, number> {
  const rows = stmt(
    db,
    `SELECT item_id AS itemId, reviewed_at AS reviewedAt FROM automation_reviews`,
  ).all() as { itemId: string; reviewedAt: number }[];
  return new Map(rows.map((row) => [row.itemId, row.reviewedAt]));
}

export function setReviewed(
  db: Db,
  args: { itemIds: readonly string[]; reviewed: boolean; now: number },
): void {
  db.transaction(() => {
    stmt(db, `DELETE FROM automation_reviews WHERE reviewed_at < ?`).run(
      args.now - REVIEW_RETENTION_MS,
    );
    const statement = args.reviewed
      ? stmt(
          db,
          `INSERT OR REPLACE INTO automation_reviews (item_id, reviewed_at) VALUES (?, ?)`,
        )
      : stmt(db, `DELETE FROM automation_reviews WHERE item_id = ?`);
    for (const itemId of args.itemIds) {
      if (args.reviewed) statement.run(itemId, args.now);
      else statement.run(itemId);
    }
  })();
}

/** Returns the automation ID for a fresh-thread Local run, or null if not spawned by a Local loop. */
export function getAutomationIdForRunThread(db: Db, threadId: string): string | null {
  const row = stmt(
    db,
    `SELECT automation_id AS automationId FROM automation_thread_marks WHERE thread_id = ?`,
  ).get(threadId) as { automationId: string } | undefined;
  return row?.automationId ?? null;
}

/** Thread IDs spawned by other runs of `automationId`, excluding `keepThreadId`. */
export function listOtherAutomationRunThreadIds(
  db: Db,
  automationId: string,
  keepThreadId: string,
): Set<string> {
  const rows = stmt(
    db,
    `SELECT thread_id AS threadId FROM automation_thread_marks WHERE automation_id = ? AND thread_id != ?`,
  ).all(automationId, keepThreadId) as { threadId: string }[];
  return new Set(rows.map((row) => row.threadId));
}
