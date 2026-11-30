import type Database from "better-sqlite3";
import {
  cloudLoginName,
  type CloudLoginProvider,
} from "@cloudroom/domain/cloud-login";
import { signInMark, waitsForSignIn } from "../lib/paused.js";
import { createAutomationId, createAutomationRunId } from "./ids.js";
import { computeNextScheduledTime } from "./schedule-helpers.js";
import {
  automationExecutionSchema,
  automationResponseSchema,
  automationRunResponseSchema,
  automationTriggerSchema,
  legacyEmptyPromptAutomationResponseSchema,
  repairableAutomationExecutionSchema,
  type AutomationExecution,
  type AutomationOrigin,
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
  run_count AS runCount, consecutive_failures AS consecutiveFailures,
  last_run_status AS lastRunStatus,
  last_run_thread_id AS lastRunThreadId, last_error AS lastError,
  created_at AS createdAt, updated_at AS updatedAt`;

const AUTOMATION_RUN_COLUMNS = `id, automation_id AS automationId, run_mode AS runMode,
  thread_id AS threadId, status, trigger, skip_reason AS skipReason,
  error, output, exit_code AS exitCode,
  idempotency_key AS idempotencyKey, scheduled_for AS scheduledFor,
  started_at AS startedAt, finished_at AS finishedAt`;

export type Db = Database.Database;

const AUTOMATION_MAX_CONSECUTIVE_FAILURES = 3;
/** Before a pause, a scheduled loop tries again 1 minute, then 15 minutes, after a failure. */
export const AUTOMATION_RETRY_DELAYS_MS = [60_000, 15 * 60_000] as const;
/** A run's error starts with this when its provider refused the work, say OpenAI's cybersecurity filter (run.ts). It
 *  fails the run, but never counts toward a pause: its retry runs on the other provider (ADR 20261119-091500). */
export const REFUSED = "Refused: ";
/** A script run's error starts with this when its room-cli got no answer from Cloudroom (script-runner.ts), and an
 *  agent run's when its machine didn't answer in time (run.ts, #2965). It counts and retries as any failure, but a cron
 *  loop stays on while a paused loop would still try again (#2656). */
export const UNAVAILABLE = "Cloudroom unavailable: ";
// A paused loop tries again on its own (ADR 20261103-235500), like Cloud loops: 1 hour, 6 hours, then daily, until 10
// failures in a row. Each try that fails adds one, so the count says how far along it is.
const PAUSE_RETRY_MS = [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
const STOP_RETRYING = 10;
const PAUSE_MARK = "%(loop paused after % consecutive failures)";
// A loop waiting for sign-in keeps its mark through other runs' ends, like an archive-paused one.
const SIGN_IN_LIKE = `%${signInMark("%")}`;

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
  runCount: number;
  consecutiveFailures: number;
  lastRunStatus: AutomationRunStatus | null;
  lastRunThreadId: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationRunRow {
  id: string;
  automationId: string;
  runMode: AutomationRunMode;
  threadId: string | null;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  skipReason: string | null;
  error: string | null;
  output: string | null;
  exitCode: number | null;
  idempotencyKey: string | null;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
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
];

export const REVIEW_RETENTION_MS = 30 * 24 * 60 * 60_000;

function automationRetryDelayMs(consecutiveFailures: number): number {
  const delays = AUTOMATION_RETRY_DELAYS_MS;
  return delays[Math.min(Math.max(consecutiveFailures, 1), delays.length) - 1]!;
}

function pausedRetryAt(consecutiveFailures: number, now: number): number | null {
  if (consecutiveFailures >= STOP_RETRYING) return null;
  const step = consecutiveFailures - AUTOMATION_MAX_CONSECUTIVE_FAILURES;
  return now + PAUSE_RETRY_MS[Math.min(Math.max(step, 0), PAUSE_RETRY_MS.length - 1)]!;
}

/** Paused loops whose time to try again came run again, keeping their failure count, so one more failure pauses them
 *  again and one success clears it. Pauses from before retries (no time saved) from the last 30 days try once too.
 *  A cron loop that stayed on through our outage instead (#2656) tries again the same way. Returns the projects whose
 *  loops changed. */
export function retryPausedAutomations(db: Db, now: number): string[] {
  const rows = db
    .prepare(
      `UPDATE automations SET
         enabled = 1,
         next_run_at = CASE WHEN trigger_type = 'webhook' THEN NULL ELSE @now END,
         last_error = NULL,
         updated_at = @now
       WHERE (enabled = 0 AND last_error LIKE @mark AND consecutive_failures < @stop
           AND (next_run_at <= @now OR (next_run_at IS NULL AND updated_at >= @since)))
         OR (enabled = 1 AND last_error LIKE @unavailable AND consecutive_failures >= @max AND next_run_at <= @now)
       RETURNING project_id AS projectId`,
    )
    .all({
      now,
      mark: PAUSE_MARK,
      unavailable: `${UNAVAILABLE}%`,
      max: AUTOMATION_MAX_CONSECUTIVE_FAILURES,
      stop: STOP_RETRYING,
      since: now - 30 * 86_400_000,
    }) as { projectId: string }[];
  return [...new Set(rows.map((row) => row.projectId))];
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

function serializeExecution(execution: AutomationExecution): string {
  return JSON.stringify(automationExecutionSchema.parse(execution));
}

function resolveAutomationUpdate(
  existing: AutomationRow,
  patch: UpdateAutomationInput,
) {
  const trigger =
    patch.trigger ?? parseAutomationTrigger(existing.triggerConfig);
  const execution =
    patch.execution ?? parseAutomationExecution(existing.execution);
  return {
    name: patch.name ?? existing.name,
    priority: patch.priority ?? existing.priority,
    trigger,
    execution,
    targetThreadId:
      patch.targetThreadId !== undefined
        ? patch.targetThreadId
        : execution.mode === "agent"
          ? (execution.targetThreadId ?? null)
          : null,
    nextRunAt:
      patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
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
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    runCount: row.runCount,
    lastRunStatus: row.lastRunStatus,
    lastRunThreadId: row.lastRunThreadId,
    lastError: row.lastError,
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
  db.prepare(
    `INSERT INTO automations (
       id, project_id, target_thread_id, name, enabled, priority, trigger_type,
       trigger_config, run_mode, execution, origin,
       created_by_thread_id, next_run_at, last_run_at, run_count,
       last_run_status, last_run_thread_id, last_error, created_at, updated_at
     ) VALUES (
       @id, @projectId, @targetThreadId, @name, @enabled, @priority, @triggerType,
       @triggerConfig, @runMode, @execution, @origin,
       @createdByThreadId, @nextRunAt, NULL, 0, NULL, NULL, NULL, @now, @now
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
    execution: serializeExecution(input.execution),
    origin: input.origin,
    createdByThreadId: input.createdByThreadId,
    nextRunAt: input.nextRunAt,
    now,
  });
  const created = getAutomation(db, id);
  if (!created) throw new Error("failed to create automation");
  return created;
}

export function getAutomation(db: Db, id: string): AutomationRow | null {
  return optionalAutomationRow(
    db
      .prepare(
        `SELECT
           ${AUTOMATION_COLUMNS}
         FROM automations WHERE id = ?`,
      )
      .get(id),
  );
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
  return db
    .prepare(
      `SELECT
         ${AUTOMATION_COLUMNS}
       FROM automations
       WHERE project_id = ?
       ORDER BY created_at DESC, id DESC`,
    )
    .all(projectId)
    .map(requiredAutomationRow);
}

/** Enabled webhook loops: the ones whose events this Mac asks the website for (src/hooks.ts). */
export function listEnabledWebhookAutomations(db: Db): AutomationRow[] {
  return db
    .prepare(
      `SELECT
         ${AUTOMATION_COLUMNS}
       FROM automations
       WHERE enabled = 1 AND trigger_type = 'webhook'
       ORDER BY created_at, id
       LIMIT 100`,
    )
    .all()
    .map(requiredAutomationRow);
}

export function listAllAutomations(db: Db): AutomationRow[] {
  return db
    .prepare(
      `SELECT
         ${AUTOMATION_COLUMNS}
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
  },
): AutomationRow | null {
  const existing = getAutomationForProject(db, args);
  if (!existing) return null;
  const next = resolveAutomationUpdate(existing, args.patch);
  const now = Date.now();
  const updated: AutomationRow = {
    ...existing,
    name: next.name,
    priority: next.priority,
    triggerType: next.trigger.triggerType,
    triggerConfig: serializeTrigger(next.trigger),
    runMode: next.execution.mode,
    execution: serializeExecution(next.execution),
    targetThreadId: next.targetThreadId,
    nextRunAt: next.nextRunAt,
    updatedAt: now,
  };
  toAutomationResponse(updated);
  db.prepare(
    `UPDATE automations SET
       name = @name,
       priority = @priority,
       trigger_type = @triggerType,
       trigger_config = @triggerConfig,
       run_mode = @runMode,
       execution = @execution,
       target_thread_id = @targetThreadId,
       next_run_at = @nextRunAt,
       updated_at = @now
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
    resetConsecutiveFailures?: boolean;
  },
): AutomationRow | null {
  db.prepare(
    `UPDATE automations SET
       enabled = @enabled,
       next_run_at = @nextRunAt,
       last_error = CASE WHEN @hasLastError THEN @lastError ELSE last_error END,
       consecutive_failures = CASE
         WHEN @resetConsecutiveFailures = 1 THEN 0
         ELSE consecutive_failures
       END,
       updated_at = @now
     WHERE id = @automationId AND project_id = @projectId`,
  ).run({
    automationId: args.automationId,
    projectId: args.projectId,
    enabled: boolToInt(args.enabled),
    nextRunAt: args.nextRunAt,
    hasLastError: args.lastError === undefined ? 0 : 1,
    lastError: args.lastError ?? null,
    resetConsecutiveFailures: boolToInt(args.resetConsecutiveFailures ?? false),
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
  db.prepare(`DELETE FROM automation_runs WHERE automation_id = ?`).run(
    args.automationId,
  );
  db.prepare(`DELETE FROM automation_thread_marks WHERE automation_id = ?`).run(
    args.automationId,
  );
  db.prepare(
    `DELETE FROM automation_review_threads WHERE automation_id = ?`,
  ).run(args.automationId);
  db.prepare(`DELETE FROM automations WHERE id = ? AND project_id = ?`).run(
    args.automationId,
    args.projectId,
  );
  return true;
}

export function listDueAutomations(
  db: Db,
  args: { now: number; limit: number; overdueBefore?: number },
): AutomationRow[] {
  if (args.limit <= 0) return [];
  const overdueBefore = args.overdueBefore ?? Number.MIN_SAFE_INTEGER;
  const pageSize = Math.max(args.limit, 100);
  const query = db.prepare(
    `SELECT
       ${AUTOMATION_COLUMNS}
     FROM automations
     WHERE enabled = 1
       AND trigger_type IN ('schedule', 'once')
       AND next_run_at IS NOT NULL
       AND next_run_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM automation_runs r
         WHERE r.automation_id = automations.id AND r.status = 'running'
       )
     ORDER BY MAX(next_run_at, COALESCE((
         SELECT MAX(r.finished_at) FROM automation_runs r
         WHERE r.automation_id = automations.id
       ), 0)) < ? ASC, priority ASC, next_run_at ASC, created_at ASC, id ASC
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
    db
      .prepare(
        `SELECT
           ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs
         WHERE automation_id = ? AND status = 'running'
         ORDER BY started_at DESC, id DESC
         LIMIT 1`,
      )
      .get(automationId),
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
      (row.triggerType !== "schedule" && row.triggerType !== "once") ||
      row.nextRunAt !== args.expectedNextRunAt
    ) {
      return { advanced: false };
    }
    if (getRunningAutomationRun(db, args.automationId)) {
      return { advanced: false };
    }
    const skip = args.skipReason != null;
    const updated = db
      .prepare(
        `UPDATE automations SET
           enabled = @enabled,
           next_run_at = @newNextRunAt,
           last_run_at = @now,
           run_count = run_count + 1,
           consecutive_failures = CASE
             WHEN @skip = 1 THEN 0
             ELSE consecutive_failures
           END,
           last_run_status = @lastRunStatus,
           last_error = CASE WHEN @skip = 1 THEN NULL ELSE last_error END,
           updated_at = @now
         WHERE id = @automationId AND next_run_at = @expectedNextRunAt
         RETURNING
           ${AUTOMATION_COLUMNS}`,
      )
      .get({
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
    db.prepare(
      `INSERT INTO automation_runs (
         id, automation_id, run_mode, thread_id, status, trigger, skip_reason,
         error, output, exit_code, idempotency_key, scheduled_for, started_at,
         finished_at
       ) VALUES (
         @id, @automationId, @runMode, NULL, @status, 'schedule', @skipReason,
         NULL, NULL, NULL, NULL, @scheduledFor, @startedAt, @finishedAt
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
    now: number;
  },
): { consecutiveFailures: number; paused: boolean; retryAt: number | null } {
  const automation = getAutomation(db, args.automationId);
  if (!automation) {
    return { consecutiveFailures: 0, paused: false, retryAt: null };
  }
  const consecutiveFailures =
    automation.consecutiveFailures + (args.error.startsWith(REFUSED) ? 0 : 1);
  const pauseRetryAt = pausedRetryAt(consecutiveFailures, args.now);
  // Our outage on a cron loop: where a pause would come, it stays on and waits as long as the pause would (ADR 0337),
  // past 10 failures too, daily (#2965). Webhook and once loops pause as before: their retries could replay a batch.
  const held =
    args.error.startsWith(UNAVAILABLE) &&
    automation.triggerType === "schedule" &&
    consecutiveFailures >= AUTOMATION_MAX_CONSECUTIVE_FAILURES;
  // Turned off by hand while this run went on, it stays off: no pause mark, so it never tries again on its own.
  const paused =
    automation.enabled &&
    !held &&
    consecutiveFailures >= AUTOMATION_MAX_CONSECUTIVE_FAILURES;
  const retryAt =
    !automation.enabled || paused
      ? null
      : held
        ? (pauseRetryAt ?? args.now + PAUSE_RETRY_MS.at(-1)!)
        : args.retrySchedule
          ? args.now + automationRetryDelayMs(consecutiveFailures)
          : null;
  const lastError = paused
    ? `${args.error} (loop paused after ${consecutiveFailures} consecutive failures)`
    : args.error;
  db.prepare(
    `UPDATE automations SET
       enabled = CASE WHEN @paused = 1 THEN 0 ELSE enabled END,
       next_run_at = CASE
         WHEN @paused = 1 THEN @pausedRetryAt
         WHEN @retryAt IS NOT NULL THEN @retryAt
         ELSE next_run_at
       END,
       consecutive_failures = @consecutiveFailures,
       last_run_status = 'failed',
       last_error = CASE WHEN enabled = 0 AND (last_error = @archivedError OR last_error LIKE @signIn) THEN last_error ELSE @lastError END,
       updated_at = @now
     WHERE id = @automationId`,
  ).run({
    automationId: args.automationId,
    archivedError: THREAD_ARCHIVED_ERROR,
    signIn: SIGN_IN_LIKE,
    paused: boolToInt(paused),
    pausedRetryAt: paused ? pauseRetryAt : null,
    retryAt,
    consecutiveFailures,
    lastError,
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
    output?: string | null;
    exitCode?: number | null;
    threadId?: string | null;
    /** A stopped or unreadable run says nothing about the loop's health. */
    keepFailureStreak?: boolean;
    now: number;
  },
): { run: AutomationRunRow; automationId: string } | null {
  return db.transaction(() => {
    const existing = getAutomationRun(db, args.runId);
    if (!existing || existing.status !== "running") return null;
    const settled = db
      .prepare(
        `UPDATE automation_runs SET
         status = @status,
         skip_reason = @skipReason,
         error = @error,
         output = @output,
         exit_code = @exitCode,
         thread_id = CASE WHEN @hasThreadId THEN @threadId ELSE thread_id END,
         finished_at = @now
       WHERE id = @runId AND status = 'running'`,
      )
      .run({
        runId: args.runId,
        status: args.status,
        skipReason: args.skipReason ?? null,
        error: args.error ?? null,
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
        retrySchedule: existing.trigger === "schedule",
        error: args.error ?? "Automation run failed",
        now: args.now,
      });
      db.prepare(
        `UPDATE automations SET
           last_run_thread_id = CASE
             WHEN @threadId IS NOT NULL THEN @threadId
             ELSE last_run_thread_id
           END
         WHERE id = @automationId`,
      ).run({
        automationId: existing.automationId,
        threadId: args.threadId ?? null,
      });
    } else {
      db.prepare(
        `UPDATE automations SET
           consecutive_failures = CASE WHEN @keep THEN consecutive_failures ELSE 0 END,
           last_run_status = @status,
           last_run_thread_id = CASE
             WHEN @threadId IS NOT NULL THEN @threadId
             ELSE last_run_thread_id
           END,
           last_error = CASE WHEN enabled = 0 AND (last_error = @archivedError OR last_error LIKE @signIn) THEN last_error ELSE NULL END,
           updated_at = @now
         WHERE id = @automationId`,
      ).run({
        automationId: existing.automationId,
        archivedError: THREAD_ARCHIVED_ERROR,
        signIn: SIGN_IN_LIKE,
        status: args.status,
        threadId: args.threadId ?? null,
        keep: args.keepFailureStreak ? 1 : 0,
        now: args.now,
      });
    }
    const run = getAutomationRun(db, args.runId);
    if (!run) return null;
    return { run, automationId: run.automationId };
  })();
}

/** A repeating loop's run whose own agent couldn't sign in is skipped, never counted: a login can't fix itself in
 *  minutes (#609). The loop turns off with a mark until a turn of that agent works here (releaseSignInHolds). Turned off
 *  by hand meanwhile, it stays off. A one-time loop's run fails as any other, as does one on agents that take turns or
 *  on a fallback agent, so its next run or retry goes to another agent (fallback.ts). */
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
  return db.transaction(() => {
    const run = getAutomationRun(db, args.runId);
    const before = run && getAutomation(db, run.automationId);
    const execution =
      before && parseRepairableAutomationExecution(before.execution);
    const { runId, threadId, error, now } = args;
    if (
      !before ||
      before.triggerType === "once" ||
      execution?.mode !== "agent" ||
      (execution.agents?.length ?? 0) > 1 ||
      execution.providerId !== args.providerId
    )
      return closeAutomationRun(db, {
        runId,
        status: "failed",
        error,
        threadId,
        now,
      });
    const closed = closeAutomationRun(db, {
      runId,
      status: "skipped",
      skipReason: `sign-in: ${error}`,
      threadId,
      keepFailureStreak: true,
      now,
    });
    if (!closed || !(before.enabled || waitsForSignIn(before.lastError)))
      return closed;
    const name =
      cloudLoginName(args.providerId as CloudLoginProvider) ?? args.providerId;
    db.prepare(
      `UPDATE automations SET enabled = 0, last_error = @error, updated_at = @now WHERE id = @id`,
    ).run({
      id: before.id,
      error: `Sign in to ${name} again. ${error}${signInMark(args.providerId)}`,
      now,
    });
    noSignInHolds.delete(db);
    return closed;
  })();
}

// Databases known to hold no loop for sign-in, so a turn's end reads nothing (#609). A new hold drops its database.
const noSignInHolds = new WeakSet<Db>();

/** A Local turn of this agent worked, so its login does: loops waiting for it go on from their next slot, the missed
 *  one skipped as a paused loop's are. One read, none while nothing waits. Returns the projects whose loops changed. */
export function releaseSignInHolds(
  db: Db,
  providerId: string,
  now: number,
): string[] {
  if (noSignInHolds.has(db)) return [];
  const holds = db
    .prepare(
      `SELECT ${AUTOMATION_COLUMNS} FROM automations WHERE enabled = 0 AND last_error LIKE @signIn`,
    )
    .all({ signIn: SIGN_IN_LIKE })
    .map(requiredAutomationRow);
  const mark = signInMark(providerId);
  const rows = holds.filter((row) => row.lastError?.endsWith(mark));
  if (rows.length === holds.length) noSignInHolds.add(db);
  for (const row of rows) {
    const trigger = parseAutomationTrigger(row.triggerConfig);
    db.prepare(
      `UPDATE automations SET enabled = @enabled, next_run_at = @next, last_error = NULL, updated_at = @now WHERE id = @id`,
    ).run({
      id: row.id,
      // One edited into a one-time loop while it waited just turns off.
      enabled: boolToInt(trigger.triggerType !== "once"),
      next:
        trigger.triggerType === "schedule"
          ? computeNextScheduledTime({ ...trigger, now })
          : null,
      now,
    });
  }
  return [...new Set(rows.map((row) => row.projectId))];
}

/** A failed scheduled run whose thread came back and did its work (#1443) counts as succeeded, and its waiting retry
 *  moves to the loop's next slot, so the slot never runs twice. A retry at or after that slot is that slot's own run,
 *  so it stays. The loop and that slot when the run can be recovered, from local checks alone. */
export function recoverableRun(
  db: Db,
  runId: string,
): { automationId: string; slot: number } | null {
  const run = getAutomationRun(db, runId);
  const automation = run && getAutomation(db, run.automationId);
  if (
    !run ||
    !automation?.enabled ||
    automation.nextRunAt === null ||
    run.status !== "failed" ||
    run.runMode !== "agent" ||
    run.trigger !== "schedule" ||
    listAutomationRuns(db, { automationId: run.automationId, limit: 1 })[0]
      ?.id !== run.id
  )
    return null;
  const trigger = parseAutomationTrigger(automation.triggerConfig);
  if (trigger.triggerType !== "schedule") return null;
  const slot = computeNextScheduledTime({
    cron: trigger.cron,
    timezone: trigger.timezone,
    now: run.startedAt,
  });
  return automation.nextRunAt < slot
    ? { automationId: automation.id, slot }
    : null;
}

/** Recovers a failed run (see recoverableRun). True when the run was recovered. */
export function recoverFailedRun(db: Db, runId: string, now: number): boolean {
  return db.transaction(() => {
    const recoverable = recoverableRun(db, runId);
    if (!recoverable) return false;
    db.prepare(
      `UPDATE automation_runs SET status = 'succeeded', error = NULL WHERE id = ?`,
    ).run(runId);
    db.prepare(
      `UPDATE automations SET next_run_at = @slot, consecutive_failures = 0, last_run_status = 'succeeded',
         last_error = NULL, updated_at = @now
       WHERE id = @id`,
    ).run({ id: recoverable.automationId, slot: recoverable.slot, now });
    return true;
  })();
}

/** A skipped agent run whose thread came back and reported, such as a plan limit's that its retry resumed (#2763),
 *  takes the report's outcome, and so does its loop's last status while it is the newest run. A script run keeps its
 *  own result: a thread it started reports as that thread's Review item. True when the run changed. */
export function settleSkippedRun(
  db: Db,
  run: AutomationRunRow,
  status: "succeeded" | "failed",
): boolean {
  if (run.runMode !== "agent") return false;
  return db.transaction(() => {
    const settled = db
      .prepare(
        `UPDATE automation_runs SET status = ?, skip_reason = NULL WHERE id = ? AND status = 'skipped'`,
      )
      .run(status, run.id);
    if (settled.changes !== 1) return false;
    if (
      listAutomationRuns(db, { automationId: run.automationId, limit: 1 })[0]
        ?.id === run.id
    )
      db.prepare(`UPDATE automations SET last_run_status = ? WHERE id = ?`).run(
        status,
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
        db
          .prepare(
            `SELECT
               ${AUTOMATION_RUN_COLUMNS}
             FROM automation_runs
             WHERE automation_id = ? AND idempotency_key = ?`,
          )
          .get(args.automationId, args.idempotencyKey),
      );
      if (existing) return { run: existing, deduped: true };
    }
    const running = getRunningAutomationRun(db, args.automationId);
    if (running) return { run: running, deduped: true };
    const runId = createAutomationRunId();
    db.prepare(
      `INSERT INTO automation_runs (
         id, automation_id, run_mode, thread_id, status, trigger, skip_reason,
         error, output, exit_code, idempotency_key, scheduled_for, started_at,
         finished_at
       ) VALUES (
         @id, @automationId, @runMode, NULL, 'running', @trigger, NULL,
         NULL, NULL, NULL, @idempotencyKey, @now, @now, NULL
       )`,
    ).run({
      id: runId,
      automationId: args.automationId,
      runMode: args.runMode,
      trigger: args.trigger ?? "manual",
      idempotencyKey: args.idempotencyKey ?? null,
      now: args.now,
    });
    // A webhook loop has no schedule, so its webhook runs are the runs it counts.
    if (args.trigger === "webhook") {
      db.prepare(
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
  return db
    .prepare(
      `SELECT
         ${AUTOMATION_RUN_COLUMNS}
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
    db
      .prepare(
        `SELECT
           ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs WHERE id = ?`,
      )
      .get(id),
  );
}

export function setAutomationRunThread(
  db: Db,
  args: { runId: string; threadId: string },
): AutomationRunRow | null {
  db.prepare(`UPDATE automation_runs SET thread_id = ? WHERE id = ?`).run(
    args.threadId,
    args.runId,
  );
  return getAutomationRun(db, args.runId);
}

export function setAutomationRunSentId(db: Db, runId: string, sentId: string): void {
  db.prepare(`UPDATE automation_runs SET sent_id = ? WHERE id = ?`).run(sentId, runId);
}

/** The thread's one run whose message Core took under one of these IDs; none or several stay unreported (#1100). */
export function getSentRun(db: Db, threadId: string, ids: string[]): AutomationRunRow | null {
  const rows = db
    .prepare(
      `SELECT ${AUTOMATION_RUN_COLUMNS} FROM automation_runs
       WHERE thread_id = ? AND sent_id IN (SELECT value FROM json_each(?))`,
    )
    .all(threadId, JSON.stringify(ids));
  return rows.length === 1 ? requiredRunRow(rows[0]) : null;
}

export function markAutomationThread(
  db: Db,
  args: { threadId: string; automationId: string; runId: string; now: number },
): void {
  db.prepare(
    `INSERT OR REPLACE INTO automation_thread_marks (
       thread_id, automation_id, run_id, created_at
     ) VALUES (?, ?, ?, ?)`,
  ).run(args.threadId, args.automationId, args.runId, args.now);
}

export function isAutomationSpawnedThread(db: Db, threadId: string): boolean {
  return (
    db
      .prepare(
        `SELECT m.thread_id FROM automation_thread_marks m
         WHERE m.thread_id = ? AND NOT EXISTS (
           SELECT 1 FROM automations a
           WHERE a.id = m.automation_id AND a.target_thread_id = m.thread_id
         ) LIMIT 1`,
      )
      .get(threadId) !== undefined
  );
}

/** A thread's wakes that have not fired yet: one-time loops it made to re-prompt itself. */
export function countWaitingWakes(db: Db, threadId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS waiting FROM automations
       WHERE enabled = 1 AND trigger_type = 'once'
         AND target_thread_id = ? AND created_by_thread_id = ?`,
    )
    .get(threadId, threadId) as { waiting: number };
  return row.waiting;
}

/** One-time loops whose run succeeded before `before`: timers and reminders that did their job. A failed or
 *  paused one stays, so its reason stays readable, and so does one set to a time after that run (#3004): it hasn't.
 *  An unreadable trigger stays too, so it can't stop the sweep. */
const FINISHED_ONCE = `trigger_type = 'once' AND enabled = 0
  AND last_run_status = 'succeeded' AND last_run_at < @before
  AND CASE WHEN json_valid(trigger_config) THEN json_extract(trigger_config, '$.runAt') <= last_run_at END`;

export function listFinishedOnceAutomations(
  db: Db,
  before: number,
): { projectId: string; automationId: string }[] {
  return db
    .prepare(
      `SELECT project_id AS projectId, id AS automationId FROM automations WHERE ${FINISHED_ONCE}`,
    )
    .all({ before }) as { projectId: string; automationId: string }[];
}

/** Deletes one and its rows in one transaction, each statement checking it again: rescheduled since it was listed, it
 *  stays. True when deleted. */
export function deleteFinishedOnceAutomation(
  db: Db,
  args: { automationId: string; before: number },
): boolean {
  const params = { automationId: args.automationId, before: args.before };
  return db.transaction(() => {
    for (const table of ["automation_runs", "automation_thread_marks", "automation_review_threads"])
      db.prepare(
        `DELETE FROM ${table} WHERE automation_id IN (SELECT id FROM automations WHERE id = @automationId AND ${FINISHED_ONCE})`,
      ).run(params);
    return (
      db.prepare(`DELETE FROM automations WHERE id = @automationId AND ${FINISHED_ONCE}`).run(params).changes === 1
    );
  })();
}

export function listRunningAutomationRuns(db: Db): AutomationRunRow[] {
  return db
    .prepare(
      `SELECT
           ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs
         WHERE status = 'running'
         ORDER BY started_at ASC, id ASC`,
    )
    .all() as AutomationRunRow[];
}

export function listRunningAutomationRunsByThread(
  db: Db,
  threadId: string,
): AutomationRunRow[] {
  return db
    .prepare(
      `SELECT
           ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs
         WHERE thread_id = ? AND status = 'running'
         ORDER BY started_at DESC, id DESC`,
    )
    .all(threadId) as AutomationRunRow[];
}

/** The run a thread's `loop report` is for (ADR 0298): its running run, else the run that started the thread (its
 *  spawn or its check script), even settled, while no other run was sent to it: a retried, recovered or continued
 *  turn there is still that run's work (#1293). A loop's own target thread, or one several runs share, can't tell
 *  them apart once they end, so it reports only while a run is running there. */
export function getThreadReportRun(
  db: Db,
  threadId: string,
): AutomationRunRow | null {
  return optionalRunRow(
    db
      .prepare(
        `SELECT
           ${AUTOMATION_RUN_COLUMNS}
         FROM automation_runs r
         WHERE (r.thread_id = @threadId AND r.status = 'running')
            OR (r.id IN (
                  SELECT run_id FROM automation_thread_marks WHERE thread_id = @threadId
                  UNION ALL
                  SELECT run_id FROM automation_review_threads WHERE thread_id = @threadId)
                AND NOT EXISTS (
                  SELECT 1 FROM automation_runs o WHERE o.thread_id = @threadId AND o.id <> r.id)
                AND NOT EXISTS (SELECT 1 FROM automations a WHERE a.target_thread_id = @threadId))
         ORDER BY r.status = 'running' DESC, r.started_at DESC, r.id DESC
         LIMIT 1`,
      )
      .get({ threadId }),
  );
}

export function listAutomationRuns(
  db: Db,
  args: {
    automationId: string;
    limit: number;
    cursor?: { startedAt: number; id: string } | null;
  },
): AutomationRunRow[] {
  const rows = args.cursor
    ? db
        .prepare(
          `SELECT
             ${AUTOMATION_RUN_COLUMNS}
           FROM automation_runs
           WHERE automation_id = ?
             AND (started_at < ? OR (started_at = ? AND id < ?))
           ORDER BY started_at DESC, id DESC
           LIMIT ?`,
        )
        .all(
          args.automationId,
          args.cursor.startedAt,
          args.cursor.startedAt,
          args.cursor.id,
          args.limit,
        )
    : db
        .prepare(
          `SELECT
             ${AUTOMATION_RUN_COLUMNS}
           FROM automation_runs
           WHERE automation_id = ?
           ORDER BY started_at DESC, id DESC
           LIMIT ?`,
        )
        .all(args.automationId, args.limit);
  return rows.map(requiredRunRow);
}

export const THREAD_ARCHIVED_ERROR =
  "Paused because its thread is archived. Unarchive the thread to resume this loop.";

export function disableAutomationsForDeletedThread(
  db: Db,
  args: { threadId: string; now: number; lastError?: string; alsoId?: string },
): AutomationRow[] {
  const params = {
    threadId: args.threadId,
    now: args.now,
    lastError: args.lastError ?? "target thread deleted",
    alsoId: args.alsoId ?? null,
    archivedError: THREAD_ARCHIVED_ERROR,
  };
  db.prepare(
    `UPDATE automations SET
       enabled = 0,
       next_run_at = NULL,
       last_error = @lastError,
       updated_at = @now
     WHERE target_thread_id = @threadId
       AND (enabled = 1 OR id = @alsoId OR last_error = @archivedError)
       AND (@lastError != @archivedError OR id = @alsoId OR NOT EXISTS (
         SELECT 1 FROM automation_runs r
         WHERE r.automation_id = automations.id AND r.status = 'running'
       ))`,
  ).run(params);
  return listThreadAutomationsPausedFor(db, params);
}

export function listThreadAutomationsPausedFor(
  db: Db,
  args: { threadId: string; lastError: string },
): AutomationRow[] {
  return db
    .prepare(
      `SELECT
         ${AUTOMATION_COLUMNS}
       FROM automations
       WHERE target_thread_id = @threadId AND enabled = 0 AND last_error = @lastError
       ORDER BY updated_at DESC`,
    )
    .all({ threadId: args.threadId, lastError: args.lastError })
    .map(requiredAutomationRow);
}

export function listArchivePausedThreadIds(db: Db): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT target_thread_id AS threadId FROM automations
         WHERE enabled = 0 AND last_error = ? AND target_thread_id IS NOT NULL`,
      )
      .all(THREAD_ARCHIVED_ERROR) as { threadId: string }[]
  ).map((row) => row.threadId);
}

export function lastRunFinishedAt(db: Db, automationId: string): number {
  const row = db
    .prepare(
      `SELECT MAX(finished_at) AS at FROM automation_runs WHERE automation_id = ?`,
    )
    .get(automationId) as { at: number | null } | undefined;
  return row?.at ?? 0;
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
  return db
    .prepare(
      `SELECT r.id, r.automation_id AS automationId, r.run_mode AS runMode,
         r.thread_id AS threadId, r.status, r.trigger, r.skip_reason AS skipReason,
         r.error, r.output, r.exit_code AS exitCode,
         r.idempotency_key AS idempotencyKey, r.scheduled_for AS scheduledFor,
         r.started_at AS startedAt, r.finished_at AS finishedAt,
         a.name, a.project_id AS projectId, a.target_thread_id AS targetThreadId
       FROM automation_runs r JOIN automations a ON a.id = r.automation_id
       WHERE r.started_at >= ? AND r.status != 'skipped'
       ORDER BY r.started_at DESC, r.id DESC
       LIMIT ?`,
    )
    .all(args.since, args.limit) as ReviewRunRow[];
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
  return db
    .prepare(
      `SELECT thread_id AS threadId, automation_id AS automationId,
         run_id AS runId, loop_name AS loopName, created_at AS createdAt
       FROM automation_review_threads
       WHERE created_at >= ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(args.since, args.limit) as ReviewThreadRow[];
}

export function isReviewThread(db: Db, threadId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM automation_review_threads WHERE thread_id = ?
         UNION ALL SELECT 1 FROM automation_runs WHERE thread_id = ?
         LIMIT 1`,
      )
      .get(threadId, threadId) !== undefined
  );
}

export function addReviewThread(db: Db, row: ReviewThreadRow): boolean {
  db.prepare(`DELETE FROM automation_review_threads WHERE created_at < ?`).run(
    row.createdAt - REVIEW_RETENTION_MS,
  );
  return (
    db
      .prepare(
        `INSERT OR IGNORE INTO automation_review_threads (
           thread_id, automation_id, run_id, loop_name, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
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
  const run = getAutomationRun(db, args.runId);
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
  const rows = db
    .prepare(
      `SELECT item_id AS itemId, reviewed_at AS reviewedAt FROM automation_reviews`,
    )
    .all() as { itemId: string; reviewedAt: number }[];
  return new Map(rows.map((row) => [row.itemId, row.reviewedAt]));
}

export function setReviewed(
  db: Db,
  args: { itemIds: readonly string[]; reviewed: boolean; now: number },
): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM automation_reviews WHERE reviewed_at < ?`).run(
      args.now - REVIEW_RETENTION_MS,
    );
    const statement = args.reviewed
      ? db.prepare(
          `INSERT OR REPLACE INTO automation_reviews (item_id, reviewed_at) VALUES (?, ?)`,
        )
      : db.prepare(`DELETE FROM automation_reviews WHERE item_id = ?`);
    for (const itemId of args.itemIds) {
      if (args.reviewed) statement.run(itemId, args.now);
      else statement.run(itemId);
    }
  })();
}
