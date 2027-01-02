import { personalProjectAllowsEnvironment } from "@cloudroom/domain";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  AUTOMATION_MAX_CONSECUTIVE_FAILURES,
  closeAutomationRun,
  countWaitingWakes,
  createAutomation,
  createManualRun,
  decodeAutomationRow,
  deleteAutomation,
  findWaitingWake,
  getAutomation,
  getAutomationForProject,
  getAutomationRun,
  getAutomationScriptSource,
  getSentRun,
  getStartingRun,
  getThreadReportRun,
  isAutomationSpawnedThread,
  linkRunThread,
  listAllAutomations,
  listAutomationRuns,
  isWakeEvent,
  listAutomationsForProject,
  listWebhookAttempts,
  markRunReport,
  parseCachedScriptAgents,
  recoverFailedRun,
  retargetAutomations,
  setAutomationEnabled,
  setReviewed,
  settleSkippedRun,
  toAutomationResponse,
  toAutomationRunResponse,
  updateAutomation,
  type AutomationRow,
  type AutomationRunRow,
  type Db,
} from "./data.js";
import { createAutomationId } from "./ids.js";
import { clearHolds } from "./fallback.js";
import { MY_TIME } from "./limits.js";
import { moveMyTime, myTimeZone, onMyTime, setMyTime } from "./my-time.js";
import {
  providerRoutingForEnvironment,
  requireOfferedModel,
  type OfferedModelsRead,
  requireKeptReasoningLevel,
  requireReasoningLevel,
  requireServiceTier,
  resolvePermissionMode,
} from "./provider-permissions.js";
import { publishAutomationChange, REVIEW_SIGNAL_PROJECT } from "./realtime.js";
import { buildReview, reportsSchema } from "./review.js";
import {
  AUTOMATION_RUNS_LIMIT_MAX,
  automationRunListResponseSchema,
  automationsOverviewResponseSchema,
  type AgentExecutionUpdate,
  type AutomationAgentSummary,
  type AutomationExecution,
  type AutomationFailureKind,
  type AutomationReadProblem,
  type AutomationReadResult,
  type AutomationResponse,
  type AutomationRunListResponse,
  type AutomationRunRpcResponse,
  type AutomationsOverviewResponse,
  type AutomationTrigger,
  type ResolvedAutomationRunsInput,
  type ResolvedCreateAutomationInput,
  type ReviewResponse,
  type RunAutomationInput,
  type UpdateAutomationInput,
} from "./rpc-types.js";
import {
  currentTurnSentIds,
  errorMessage,
  executeAgentRun,
  executeScriptRun,
  signedOut,
} from "./run.js";
import {
  computeInitialNextRunAt,
  computeNextRecurringTime,
  validateIntervalDefinition,
  validateOnceDefinition,
  validateScheduleDefinition,
} from "./schedule-helpers.js";
import { listLiveProjects, loopWaitingReason } from "./scheduler.js";
import type { ScriptRunScope } from "./script-runner.js";

type ServiceApi = Pick<RoomPluginApi, "realtime" | "log"> & {
  sdk: {
    projects: Pick<RoomPluginApi["sdk"]["projects"], "get" | "list"> &
      Partial<Pick<RoomPluginApi["sdk"]["projects"], "defaultExecutionOptions">>;
    providers: Pick<RoomPluginApi["sdk"]["providers"], "list">;
    system?: Pick<
      RoomPluginApi["sdk"]["system"],
      "config" | "executionOptions" | "providerStates" | "usageLimits"
    >;
    threads: Pick<RoomPluginApi["sdk"]["threads"], "get" | "send" | "spawn"> &
      Partial<Pick<RoomPluginApi["sdk"]["threads"], "output" | "update">>;
    // Webhook loops' URLs live on the website (ADR 0262).
    cloudroom?: Pick<RoomPluginApi["sdk"]["cloudroom"], "automations"> &
      Partial<Pick<RoomPluginApi["sdk"]["cloudroom"], "status">>;
  };
};

export interface AutomationService {
  overview(): Promise<AutomationsOverviewResponse>;
  /** `wakes`: only wake events, or only loops. Without it, both. */
  list(input: { projectId: string; wakes?: boolean }): AutomationReadResult[];
  get(input: {
    projectId: string;
    automationId: string;
  }): Promise<AutomationReadResult>;
  /** `models`: the read a template's model fallback already made where the loop runs, so the check reuses it (#3907). */
  create(
    input: ResolvedCreateAutomationInput,
    models?: OfferedModelsRead | null,
  ): Promise<AutomationResponse>;
  update(input: UpdateAutomationInput): Promise<AutomationResponse>;
  /** Moves the loops on My time to the user's zone now. */
  moveMyTime(): Promise<void>;
  /** Points thread `from`'s loops and wake events at the fresh thread `to`. */
  handOver(from: string, to: string): void;
  /** `wake`: only if it is a wake event (`room-cli wake cancel`). */
  delete(input: {
    projectId: string;
    automationId: string;
    wake?: boolean;
  }): Promise<{ ok: true }>;
  pause(input: { projectId: string; automationId: string }): AutomationResponse;
  /** A loop its failures or a sign-in paused runs at once. Rejects with why when it failed again within 10 seconds. */
  resume(input: {
    projectId: string;
    automationId: string;
  }): Promise<AutomationResponse>;
  run(input: RunAutomationInput): Promise<AutomationRunRpcResponse>;
  /** Runs a batch of webhook events. True once a run has taken them; false while it must wait or try again. */
  runWebhook(input: {
    automationId: string;
    batch: string;
    events: string;
  }): Promise<boolean>;
  /** A webhook loop's new secret URL; the old one stops working. */
  newWebhookUrl(input: {
    projectId: string;
    automationId: string;
  }): Promise<AutomationResponse>;
  runs(input: ResolvedAutomationRunsInput): AutomationRunListResponse;
  review(): Promise<ReviewResponse>;
  markReviewed(input: { itemIds: string[]; reviewed: boolean }): { ok: true };
  linkThread(input: { runId: string; threadId: string }): { linked: boolean };
  /** `room-cli loop report` in a Local loop run: saved with Cloud runs on the website (ADR 0298). */
  report(input: LoopReport): Promise<{ reported: true; nextRunAt?: number }>;
  /** Whether `report` finds a Local run for this thread: the server's loop grant opens exactly then (#5023). */
  hasReportRun(threadId: string): Promise<boolean>;
}

export interface LoopReport {
  threadId: string;
  outcome: string;
  confidence: string;
  reason: string;
  actions: string[];
  nextMs?: number;
}

const MIN_LOCAL_NEXT_MS = 60_000;
const MAX_LOCAL_PACING_MS = 30 * 24 * 60 * 60_000;
const MIN_LOCAL_BACKOFF_MAX_MS = 15 * 60_000;
const LOCAL_BACKOFF_AFTER = 3;
const RESUME_WAIT_MS = 10_000;

function validateLoopControls(
  trigger: ResolvedCreateAutomationInput["trigger"],
  execution: AutomationExecution,
): void {
  if (execution.mode !== "agent") return;
  if (execution.singlePin && execution.targetThreadId !== undefined) {
    throw new Error("--single-pin only applies to loops that start a new thread each run.");
  }
  if (execution.ifChanged && trigger.triggerType !== "schedule") {
    throw new Error("--if-changed only applies to scheduled (--cron) loops.");
  }
  if (execution.backoff) {
    if (trigger.triggerType !== "schedule") {
      throw new Error("--backoff only applies to scheduled (--cron) loops.");
    }
    if (
      execution.backoff.maxMs < MIN_LOCAL_BACKOFF_MAX_MS ||
      execution.backoff.maxMs > MAX_LOCAL_PACING_MS
    ) {
      throw new Error("Use --max-interval between 15m and 30d (for example 24h).");
    }
  }
}

function requireProjectAutomation(
  db: Db,
  args: { projectId: string; automationId: string },
): AutomationRow {
  const automation = getAutomationForProject(db, args);
  if (!automation) throw new Error("Loop not found");
  return automation;
}

function validateTrigger(
  trigger: ResolvedCreateAutomationInput["trigger"],
  now = Date.now(),
): void {
  if (trigger.triggerType === "schedule") {
    validateScheduleDefinition({
      cron: trigger.cron,
      timezone: trigger.timezone,
    });
  } else if (trigger.triggerType === "interval") {
    validateIntervalDefinition(trigger.intervalSeconds);
  } else if (trigger.triggerType === "once") {
    validateOnceDefinition({ runAt: trigger.runAt, now });
  }
}

function assertTriggerAllowedForExecution(
  trigger: ResolvedCreateAutomationInput["trigger"],
  execution: Pick<AutomationExecution, "mode">,
): void {
  if (
    trigger.triggerType === "interval" &&
    trigger.intervalSeconds < 60 &&
    execution.mode !== "script"
  ) {
    throw new Error(
      "Sub-minute intervals (under 60s) are only supported for script loops.",
    );
  }
}

function computeNextRunAt(
  trigger: ResolvedCreateAutomationInput["trigger"],
  now: number,
): number | null {
  if (trigger.triggerType === "webhook") return null;
  if (trigger.triggerType === "once") return trigger.runAt;
  return computeNextRecurringTime(trigger, now);
}

const MAX_WAITING_WAKES = 5;

/** A thread a loop started can't make loops, or its runs could start threads without end. A wake is the exception:
 *  a one-time re-prompt of that same thread starts no thread. A few at a time, so a run can't flood itself. */
function assertNotRecursiveCreation(
  db: Db,
  payload: Pick<
    ResolvedCreateAutomationInput,
    "createdByThreadId" | "trigger" | "execution"
  >,
): void {
  const threadId = payload.createdByThreadId;
  if (threadId === undefined || !isAutomationSpawnedThread(db, threadId)) return;
  const wake =
    payload.trigger.triggerType === "once" &&
    payload.execution.mode === "agent" &&
    payload.execution.targetThreadId === threadId;
  if (!wake) throw new Error("Loop-spawned threads cannot create loops");
  if (countWaitingWakes(db, threadId) >= MAX_WAITING_WAKES) {
    throw new Error(
      `This thread already has ${MAX_WAITING_WAKES} wake events waiting. Wait for one to fire, or cancel one with room-cli wake cancel.`,
    );
  }
}

type ProjectExecutionDefaults = Awaited<
  ReturnType<RoomPluginApi["sdk"]["projects"]["defaultExecutionOptions"]>
>;

async function resolveOverviewScriptAgents(
  row: AutomationRow,
  automation: AutomationReadResult,
  projectDefaults: (projectId: string) => Promise<ProjectExecutionDefaults>,
): Promise<AutomationAgentSummary[] | undefined> {
  if ("problem" in automation || automation.execution.mode !== "script") {
    return undefined;
  }
  const agents = parseCachedScriptAgents(row) ?? [];
  if (agents.every((agent) => !Object.values(agent).includes(null))) {
    return agents;
  }
  const defaults = await projectDefaults(automation.projectId);
  if (defaults === null) return agents;
  return agents.map((agent) =>
    (agent.providerId ?? defaults.providerId) === defaults.providerId
      ? {
          providerId: defaults.providerId,
          model: agent.model ?? defaults.model,
          reasoningLevel: agent.reasoningLevel ?? defaults.reasoningLevel,
        }
      : agent,
  );
}

type AutomationWriteOperation = "run" | "pause" | "resume" | "update";

const MISSING_PROMPT_OPERATION: Record<AutomationWriteOperation, string> = {
  run: "it can run",
  pause: "it can be paused",
  resume: "it can be resumed",
  update: "other fields can be updated",
};

const INVALID_DATA_OPERATION: Record<AutomationWriteOperation, string> = {
  run: "run",
  pause: "paused",
  resume: "resumed",
  update: "updated",
};

function automationWriteError(
  row: AutomationRow,
  operation: AutomationWriteOperation,
  problem: AutomationReadProblem["problem"],
): Error {
  return problem === "missing-agent-prompt"
    ? new Error(
        `Loop "${row.name}" requires a prompt before ${MISSING_PROMPT_OPERATION[operation]}. Edit it and add a prompt first.`,
      )
    : new Error(
        `Loop "${row.name}" has invalid stored data and cannot be ${INVALID_DATA_OPERATION[operation]}. Delete it and recreate it.`,
      );
}

function requireCanonicalAutomationForWrite(
  row: AutomationRow,
  operation: AutomationWriteOperation,
): AutomationResponse {
  const decoded = decodeAutomationRow(row);
  if ("error" in decoded) {
    throw automationWriteError(row, operation, decoded.automation.problem);
  }
  return decoded.automation;
}

function withMyTimeMark(
  db: Db,
  automation: AutomationResponse,
): AutomationResponse {
  const { id, trigger } = automation;
  return trigger.triggerType === "schedule" &&
    onMyTime(db, id, trigger.timezone)
    ? { ...automation, myTime: true }
    : automation;
}

/** `timezone: "mine"` as the user's zone now. */
async function resolveTrigger(
  room: Pick<ServiceApi, "sdk">,
  trigger: AutomationTrigger,
): Promise<AutomationTrigger> {
  return trigger.triggerType === "schedule" && trigger.timezone === MY_TIME
    ? { ...trigger, timezone: await myTimeZone(room) }
    : trigger;
}

/** Remembers whether a loop saved with this schedule follows the user's zone. */
function followTrigger(
  db: Db,
  id: string,
  asked: AutomationTrigger,
  saved: AutomationTrigger,
): void {
  const follows =
    asked.triggerType === "schedule" && asked.timezone === MY_TIME;
  setMyTime(
    db,
    id,
    follows && saved.triggerType === "schedule" ? saved.timezone : null,
  );
}

function toStoredAutomationReadResult(
  room: Pick<ServiceApi, "log">,
  db: Db,
  row: AutomationRow,
): AutomationReadResult {
  const decoded = decodeAutomationRow(row);
  if (!("error" in decoded)) {
    const waitingReason = loopWaitingReason(db, row);
    return {
      ...withMyTimeMark(db, decoded.automation),
      ...(waitingReason === undefined ? {} : { waitingReason }),
    };
  }
  if (decoded.automation.problem === "invalid-stored-data") {
    room.log.warn(
      `Malformed stored automation ${row.id}: ${decoded.error.message}`,
    );
  }
  return decoded.automation;
}

function toEditableAutomationReadResult(
  room: Pick<ServiceApi, "log">,
  db: Db,
  row: AutomationRow,
): AutomationReadResult {
  const automation = toStoredAutomationReadResult(room, db, row);
  if ("problem" in automation || automation.execution.mode !== "script") {
    return automation;
  }
  const source =
    getAutomationScriptSource(db, row.id) ?? automation.execution.script;
  if (source === undefined) {
    throw new Error("Script source was not found");
  }
  const { scriptFile: _scriptFile, ...execution } = automation.execution;
  return {
    ...automation,
    execution: {
      ...execution,
      script: source,
    },
  };
}

function encodeRunCursor(startedAt: number, id: string): string {
  return Buffer.from(`${startedAt}:${id}`, "utf8").toString("base64url");
}

function parseRunCursor(
  cursor: string | undefined,
): { startedAt: number; id: string } | null {
  if (cursor === undefined) return null;
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator <= 0) throw new Error("Invalid runs cursor");
  const startedAt = Number(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (!Number.isFinite(startedAt) || id.length === 0) {
    throw new Error("Invalid runs cursor");
  }
  return { startedAt, id };
}

/** Each agent of a loop that takes turns must be available where the loop runs. */
async function checkLoopAgents(
  bb: Parameters<typeof resolvePermissionMode>[0],
  execution: AutomationExecution,
): Promise<void> {
  if (execution.mode !== "agent") return;
  const routing = providerRoutingForEnvironment(execution.environment);
  for (const agent of execution.agents ?? []) {
    await resolvePermissionMode(
      bb,
      agent.providerId,
      execution.permissionMode,
      routing,
    );
    if (agent.reasoningLevel !== undefined)
      await requireReasoningLevel(
        bb,
        agent.providerId,
        agent.reasoningLevel,
        routing,
      );
  }
}

/** A loop's new models must be offered where it runs (#3815). One it already stores there is kept, so a loop whose
 *  provider has since dropped its model still loads, lists, and takes other changes. A same-thread loop or wake sends
 *  to its thread without a model, so its model is never run and never checked. */
async function checkLoopModels(
  bb: Parameters<typeof requireOfferedModel>[0],
  projectId: string,
  execution: AutomationExecution,
  stored?: AutomationExecution,
  models?: OfferedModelsRead | null,
): Promise<void> {
  if (execution.mode !== "agent" || execution.targetThreadId !== undefined)
    return;
  const key = (agent: { providerId: string; model: string }) =>
    `${agent.providerId}\0${agent.model}`;
  const checked = new Set(
    stored?.mode === "agent" &&
      JSON.stringify(stored.environment) ===
        JSON.stringify(execution.environment)
      ? [stored, ...(stored.agents ?? [])].map(key)
      : [],
  );
  for (const agent of [execution, ...(execution.agents ?? [])]) {
    if (checked.has(key(agent))) continue;
    checked.add(key(agent));
    await requireOfferedModel(
      bb,
      agent,
      execution.environment,
      projectId,
      models,
    );
  }
}

function applyAgentExecutionUpdate(
  execution: AutomationExecution,
  update: AgentExecutionUpdate,
): Extract<AutomationExecution, { mode: "agent" }> {
  if (execution.mode !== "agent") {
    throw new Error(
      "Agent execution options can only update agent automations",
    );
  }

  const next = {
    ...execution,
    ...(update.prompt !== undefined ? { prompt: update.prompt } : {}),
    ...(update.providerId !== undefined
      ? { providerId: update.providerId }
      : {}),
    ...(update.model !== undefined ? { model: update.model } : {}),
    ...(update.reasoningLevel !== undefined
      ? { reasoningLevel: update.reasoningLevel }
      : {}),
    ...(update.permissionMode !== undefined
      ? { permissionMode: update.permissionMode }
      : {}),
  };
  if (update.serviceTier === null) {
    delete next.serviceTier;
  } else if (update.serviceTier !== undefined) {
    next.serviceTier = update.serviceTier;
  }
  if (update.pinModel) next.pinModel = true;
  else if (update.pinModel === false) delete next.pinModel;
  if (update.singlePin) next.singlePin = true;
  else if (update.singlePin === false) delete next.singlePin;
  if (update.fallback) delete next.fallback;
  else if (update.fallback === false) next.fallback = false;
  if (update.ifChanged === null) {
    delete next.ifChanged;
  } else if (update.ifChanged !== undefined) {
    const keepSha =
      execution.ifChanged &&
      (execution.ifChanged.branch ?? "") === (update.ifChanged.branch ?? "")
        ? execution.ifChanged.lastSha
        : undefined;
    next.ifChanged = {
      ...(update.ifChanged.branch ? { branch: update.ifChanged.branch } : {}),
      ...(keepSha ? { lastSha: keepSha } : {}),
    };
  }
  if (update.backoff === null) {
    delete next.backoff;
  } else if (update.backoff !== undefined) {
    next.backoff = { maxMs: update.backoff.maxMs, streak: 0 };
  }
  // A new list starts with its first agent; one agent, or a change to the agent alone, ends the turns.
  const [first, ...rest] = update.agents ?? [];
  if (first !== undefined) {
    Object.assign(next, {
      providerId: first.providerId,
      model: first.model,
      reasoningLevel: first.reasoningLevel ?? "medium",
    });
    if (first.serviceTier === undefined) delete next.serviceTier;
    else next.serviceTier = first.serviceTier;
  }
  if (rest.length > 0) next.agents = update.agents;
  else if (
    first !== undefined ||
    update.providerId !== undefined ||
    update.model !== undefined ||
    update.reasoningLevel !== undefined ||
    update.serviceTier !== undefined
  )
    delete next.agents;
  if (update.target === undefined) return next;
  delete next.moved;
  if (update.target.type === "target-thread") {
    if (update.singlePin === undefined) delete next.singlePin;
    return { ...next, targetThreadId: update.target.threadId };
  }
  const { targetThreadId: _targetThreadId, ...withoutTargetThread } = next;
  return {
    ...withoutTargetThread,
    environment: update.target.environment,
  };
}

async function projectNameById(
  room: Pick<ServiceApi, "sdk" | "log">,
): Promise<Map<string, string>> {
  try {
    return new Map(
      (await listLiveProjects(room)).map((project) => [
        project.id,
        project.name ?? project.id,
      ]),
    );
  } catch (error) {
    room.log.warn(
      `Failed to list projects for automations overview: ${errorMessage(error)}`,
    );
    return new Map();
  }
}

const projectAvailableSchema = z
  .object({ id: z.string(), kind: z.string().optional() })
  .passthrough();

async function requireProjectAvailable(
  room: Pick<ServiceApi, "sdk">,
  projectId: string,
): Promise<{ kind?: string }> {
  try {
    return projectAvailableSchema.parse(
      await room.sdk.projects.get({ projectId }),
    );
  } catch (error) {
    throw new Error(
      `Project ${projectId} is not available: ${errorMessage(error)}`,
    );
  }
}

/** A fresh-thread loop in the Personal project must pass thread creation's workspace rule, or every run fails. */
function assertLoopWorkspace(
  project: { kind?: string },
  execution: AutomationExecution,
): void {
  if (
    project.kind === "personal" &&
    execution.mode === "agent" &&
    execution.targetThreadId === undefined &&
    !personalProjectAllowsEnvironment(execution.environment)
  ) {
    throw new Error(
      "Personal project loops must use the personal workspace. Leave out --environment and --new-environment, or create the loop in the project that owns this folder.",
    );
  }
}

/** A webhook run has taken its events once its agent's thread started or its script finished; a script's silent
 *  tick counts. A run cut off before either, or that failed, has not. */
function tookEvents(run: AutomationRunRow): boolean {
  return (
    run.status === "succeeded" ||
    (run.status === "running" && run.threadId !== null) ||
    (run.status === "skipped" && run.exitCode === 0)
  );
}

/** A Local webhook loop's URL from the website, which keeps the events while this Mac is off (ADR 0262). */
async function webhookUrl(
  room: ServiceApi,
  automationId: string,
): Promise<string> {
  if (!room.sdk.cloudroom)
    throw new Error("Webhook loops need a Cloudroom account.");
  const { url } = await room.sdk.cloudroom.automations({
    action: "hook",
    local: automationId,
  });
  if (!url) throw new Error("The website returned no webhook URL.");
  return url;
}

export function createAutomationService(args: {
  bb: ServiceApi;
  db: Db;
  pluginDataDir: string;
  serverUrl: string;
  scriptRuns?: ScriptRunScope;
  onScheduleChange?: () => void;
}): AutomationService {
  const { bb, db, pluginDataDir, serverUrl, scriptRuns, onScheduleChange } =
    args;
  /** Loop reports uploading now, by run ID. */
  const uploads = new Map<string, Set<{ overlapped: boolean }>>();

  /** The Local run a report from this thread goes to; a wake event's goes to the run that started its thread. */
  async function findReportRun(threadId: string) {
    const turn =
      getThreadReportRun(db, threadId) ??
      getSentRun(db, threadId, await currentTurnSentIds(bb, threadId));
    const due = turn ? getAutomation(db, turn.automationId) : null;
    const wake = due !== null && isWakeEvent(due);
    const run = wake ? getStartingRun(db, threadId) : turn;
    const automation = wake ? run && getAutomation(db, run.automationId) : due;
    return { turn, due, wake, run, automation };
  }

  async function dispatchRun(
    automation: AutomationRow,
    run: AutomationRunRow,
    execution: AutomationExecution,
    events?: string,
  ): Promise<void> {
    publishAutomationChange(
      bb,
      automation.projectId,
      "automation-runs-changed",
    );
    const closeFailedRun = (
      error: unknown,
      failureKind?: AutomationFailureKind | null,
    ): void => {
      closeAutomationRun(db, {
        runId: run.id,
        status: "failed",
        error: errorMessage(error),
        failureKind: failureKind ?? null,
        now: Date.now(),
      });
    };
    try {
      if (execution.mode === "agent") {
        await executeAgentRun(bb, db, {
          automation,
          run,
          execution,
          onFailure: closeFailedRun,
          ...(events === undefined ? {} : { events }),
        });
      } else {
        await executeScriptRun(bb, db, {
          pluginDataDir,
          automation,
          run,
          execution,
          onFailure: closeFailedRun,
          serverUrl,
          scriptRuns,
          ...(onScheduleChange ? { onFinished: onScheduleChange } : {}),
          ...(events === undefined ? {} : { events }),
        });
      }
    } catch (error) {
      if (scriptRuns?.stopped || !db.open) return;
      closeFailedRun(error);
      bb.log.error(
        `Automation run ${run.id} failed unexpectedly: ${errorMessage(error)}`,
      );
      publishAutomationChange(bb, automation.projectId, [
        "automations-changed",
        "automation-runs-changed",
      ]);
    }
  }

  return {
    async overview() {
      const projects = await projectNameById(bb);
      const defaultsByProject = new Map<
        string,
        Promise<ProjectExecutionDefaults>
      >();
      const projectDefaults = (projectId: string) => {
        const cached =
          defaultsByProject.get(projectId) ??
          (
            bb.sdk.projects.defaultExecutionOptions?.({ projectId }) ??
            Promise.resolve(null)
          ).catch(() => null);
        defaultsByProject.set(projectId, cached);
        return cached;
      };
      const automations: AutomationsOverviewResponse["automations"] = [];
      for (const row of listAllAutomations(db)) {
        if (isWakeEvent(row)) continue;
        const projectName = projects.get(row.projectId);
        if (projects.size > 0 && projectName === undefined) continue;
        const automation = toStoredAutomationReadResult(bb, db, row);
        const agents = await resolveOverviewScriptAgents(
          row,
          automation,
          projectDefaults,
        );
        automations.push({
          automation,
          project: {
            id: row.projectId,
            name: projectName ?? row.projectId,
          },
          ...(agents === undefined ? {} : { scriptAgents: agents }),
        });
      }
      return automationsOverviewResponseSchema.parse({ automations });
    },

    list(input) {
      return listAutomationsForProject(db, input.projectId)
        .filter((row) => input.wakes === undefined || isWakeEvent(row) === input.wakes)
        .map((row) => toStoredAutomationReadResult(bb, db, row));
    },

    async get(input) {
      return toEditableAutomationReadResult(
        bb,
        db,
        requireProjectAutomation(db, input),
      );
    },

    async create(asked, models) {
      const payload = {
        ...asked,
        trigger: await resolveTrigger(bb, asked.trigger),
      };
      const project = await requireProjectAvailable(bb, payload.projectId);
      assertLoopWorkspace(project, payload.execution);
      const now = Date.now();
      validateTrigger(payload.trigger, now);
      assertTriggerAllowedForExecution(payload.trigger, payload.execution);
      validateLoopControls(payload.trigger, payload.execution);
      assertNotRecursiveCreation(db, payload);
      await checkLoopAgents(bb, payload.execution);
      if (payload.execution.mode === "agent") {
        await resolvePermissionMode(
          bb,
          payload.execution.providerId,
          payload.execution.permissionMode,
          providerRoutingForEnvironment(payload.execution.environment),
        );
      }
      await checkLoopModels(
        bb,
        payload.projectId,
        payload.execution,
        undefined,
        models,
      );
      if (
        payload.execution.mode === "script" &&
        payload.execution.script === undefined
      ) {
        throw new Error("Missing script content.");
      }
      const automationId = createAutomationId();
      // A Local webhook loop lets anyone with its URL prompt an agent on this Mac, so one an agent makes starts
      // paused until a person turns it on in the Loops panel (ADR 0260, 0262).
      const webhook = payload.trigger.triggerType === "webhook";
      const enabled =
        payload.enabled && !(webhook && payload.origin === "agent");
      const input = {
        id: automationId,
        projectId: payload.projectId,
        name: payload.name,
        enabled,
        trigger: payload.trigger,
        runMode: payload.execution.mode,
        execution: payload.execution,
        origin: payload.origin,
        createdByThreadId: payload.createdByThreadId ?? null,
        ...(payload.priority !== undefined
          ? { priority: payload.priority }
          : {}),
        nextRunAt: computeInitialNextRunAt({
          trigger: payload.trigger,
          enabled,
          now,
        }),
      };
      // The same wake asked for again (a second click, a remounted card) returns the waiting one:
      // two would re-prompt the thread back to back (#3497).
      const waiting = findWaitingWake(db, input);
      if (waiting) return toAutomationResponse(waiting);
      const created = createAutomation(db, input);
      followTrigger(db, created.id, asked.trigger, payload.trigger);
      // Its URL is shown only now. A loop that can't get one isn't kept.
      let url: string | undefined;
      if (webhook) {
        try {
          url = await webhookUrl(bb, created.id);
        } catch (error) {
          deleteAutomation(db, {
            projectId: payload.projectId,
            automationId: created.id,
          });
          throw error;
        }
      }
      if (enabled) onScheduleChange?.();
      publishAutomationChange(bb, payload.projectId, "automations-changed");
      return {
        ...withMyTimeMark(db, toAutomationResponse(created)),
        ...(url ? { webhookUrl: url } : {}),
      };
    },

    async update(asked) {
      const input = asked.trigger
        ? { ...asked, trigger: await resolveTrigger(bb, asked.trigger) }
        : asked;
      const project = await requireProjectAvailable(bb, input.projectId);
      const current = requireProjectAutomation(db, input);
      const currentAutomation = decodeAutomationRow(current).automation;
      if (
        "problem" in currentAutomation &&
        currentAutomation.problem === "invalid-stored-data"
      ) {
        throw automationWriteError(
          current,
          "update",
          currentAutomation.problem,
        );
      }
      if (input.execution !== undefined && input.agent !== undefined) {
        throw new Error("execution and agent updates cannot be combined");
      }
      const now = Date.now();
      const currentExecution = currentAutomation.execution;
      const patch: Parameters<typeof updateAutomation>[1]["patch"] = {};
      let threadMoved = false;
      if (input.name !== undefined) patch.name = input.name;
      if (input.priority !== undefined) patch.priority = input.priority;
      if (input.trigger !== undefined) {
        if (
          (input.trigger.triggerType === "webhook") !==
          (current.triggerType === "webhook")
        ) {
          throw new Error(
            "A loop can't switch to or from a webhook trigger. Create a new loop instead.",
          );
        }
        validateTrigger(input.trigger, now);
        patch.trigger = input.trigger;
        patch.nextRunAt = current.enabled
          ? computeNextRunAt(input.trigger, now)
          : null;
      }
      if (input.execution !== undefined) {
        await checkLoopAgents(bb, input.execution);
        if (input.execution.mode === "agent") {
          await resolvePermissionMode(
            bb,
            input.execution.providerId,
            input.execution.permissionMode,
            providerRoutingForEnvironment(input.execution.environment),
          );
        } else if (
          input.execution.script === undefined &&
          getAutomationScriptSource(db, current.id) === null
        ) {
          throw new Error("Missing script content.");
        }
        await checkLoopModels(
          bb,
          input.projectId,
          input.execution,
          currentExecution,
        );
        patch.execution = input.execution;
      }
      if (input.agent !== undefined) {
        const updatedExecution = applyAgentExecutionUpdate(
          currentExecution,
          input.agent,
        );
        if (
          input.agent.providerId !== undefined ||
          input.agent.permissionMode !== undefined ||
          input.agent.target?.type === "environment"
        ) {
          await resolvePermissionMode(
            bb,
            updatedExecution.providerId,
            updatedExecution.permissionMode,
            providerRoutingForEnvironment(updatedExecution.environment),
          );
        }
        if (
          input.agent.providerId !== undefined ||
          input.agent.reasoningLevel !== undefined
        ) {
          await requireReasoningLevel(
            bb,
            updatedExecution.providerId,
            updatedExecution.reasoningLevel,
            providerRoutingForEnvironment(updatedExecution.environment),
          );
        }
        if (
          input.agent.providerId !== undefined ||
          input.agent.serviceTier !== undefined
        ) {
          await requireServiceTier(
            bb,
            updatedExecution.providerId,
            updatedExecution.serviceTier,
            providerRoutingForEnvironment(updatedExecution.environment),
          );
        }
        if (input.agent.agents !== undefined) {
          if (updatedExecution.targetThreadId !== undefined && input.agent.agents.length > 1) {
            throw new Error(
              "A same-thread loop runs in one thread and can't take turns across agents.",
            );
          }
          await checkLoopAgents(bb, {
            ...updatedExecution,
            agents: input.agent.agents,
          });
        }
        await checkLoopModels(
          bb,
          input.projectId,
          updatedExecution,
          currentExecution,
        );
        // A new model keeps the loop's reasoning level only if it offers it (#4498). A same-thread loop's model never runs.
        const checkedLevel =
          input.agent.reasoningLevel === undefined &&
          input.agent.agents === undefined &&
          updatedExecution.targetThreadId === undefined &&
          currentExecution.mode === "agent" &&
          (updatedExecution.providerId !== currentExecution.providerId ||
            updatedExecution.model !== currentExecution.model) &&
          (await requireKeptReasoningLevel(
            bb,
            updatedExecution,
            updatedExecution.environment,
            input.projectId,
          ));
        // A run may have saved a newer commit or streak during the checks, so the edit goes onto the row as it is now.
        const latest = decodeAutomationRow(
          requireProjectAutomation(db, input),
        ).automation;
        // An agent changed during a check that ran is refused, never saved unchecked. A skipped check saves as before.
        if (
          checkedLevel &&
          currentExecution.mode === "agent" &&
          (!("execution" in latest) ||
            latest.execution.mode !== "agent" ||
            latest.execution.providerId !== currentExecution.providerId ||
            latest.execution.model !== currentExecution.model ||
            latest.execution.reasoningLevel !== currentExecution.reasoningLevel)
        )
          throw new Error(
            "The loop changed while checking its model. Run the update again.",
          );
        const nextExecution =
          "execution" in latest
            ? applyAgentExecutionUpdate(latest.execution, input.agent)
            : updatedExecution;
        // Updating a same-thread loop's agent switches its target thread directly and clears any fallback move state.
        if (
          nextExecution.mode === "agent" &&
          nextExecution.targetThreadId !== undefined &&
          (input.agent.providerId !== undefined ||
            input.agent.model !== undefined ||
            input.agent.reasoningLevel !== undefined ||
            input.agent.serviceTier !== undefined ||
            input.agent.agents !== undefined)
        ) {
          threadMoved = !!(await bb.sdk.threads.update?.({
            threadId: nextExecution.targetThreadId,
            providerId: nextExecution.providerId,
            model: nextExecution.model,
            reasoningLevel: nextExecution.reasoningLevel,
          }));
          patch.execution = nextExecution.moved
            ? { ...nextExecution, moved: undefined }
            : nextExecution;
        } else {
          patch.execution = nextExecution;
        }
      }
      if (patch.execution !== undefined)
        assertLoopWorkspace(project, patch.execution);
      assertTriggerAllowedForExecution(
        patch.trigger ?? currentAutomation.trigger,
        patch.execution ?? currentExecution,
      );
      const nextTrigger = patch.trigger ?? currentAutomation.trigger;
      const explicitControls =
        (input.agent !== undefined &&
          (input.agent.ifChanged !== undefined || input.agent.backoff !== undefined)) ||
        (input.execution?.mode === "agent" &&
          (input.execution.ifChanged !== undefined || input.execution.backoff !== undefined));
      if (
        patch.trigger !== undefined &&
        nextTrigger.triggerType !== "schedule" &&
        !explicitControls &&
        (patch.execution ?? currentExecution).mode === "agent"
      ) {
        const exec = (patch.execution ?? currentExecution) as Extract<
          AutomationExecution,
          { mode: "agent" }
        >;
        if (exec.ifChanged !== undefined || exec.backoff !== undefined) {
          const { ifChanged: _ic, backoff: _bo, ...rest } = exec;
          patch.execution = rest;
        }
      }
      validateLoopControls(nextTrigger, patch.execution ?? currentExecution);
      if (
        patch.trigger !== undefined &&
        (patch.execution ?? currentExecution).mode === "agent"
      ) {
        const exec = (patch.execution ?? currentExecution) as Extract<
          AutomationExecution,
          { mode: "agent" }
        >;
        if (exec.backoff?.streak) {
          patch.execution = {
            ...exec,
            backoff: { maxMs: exec.backoff.maxMs, streak: 0 },
          };
        }
      }
      if (
        "problem" in currentAutomation &&
        currentAutomation.problem === "missing-agent-prompt" &&
        (patch.execution === undefined ||
          (patch.execution.mode === "agent" && patch.execution.prompt === ""))
      ) {
        throw automationWriteError(
          current,
          "update",
          currentAutomation.problem,
        );
      }
      const nextLoop = patch.execution ?? currentExecution;
      // A loop waiting for its agent's sign-in goes on at its next slot once an edit gives it another agent, or agents
      // that take turns (#609): a same-thread loop only once its thread moved. A webhook loop waits for a person.
      let updated = updateAutomation(db, {
        projectId: input.projectId,
        automationId: input.automationId,
        patch,
        ...(nextTrigger.triggerType !== "webhook" &&
          (nextLoop.mode !== "agent" ||
            nextLoop.targetThreadId === undefined ||
            threadMoved) && {
            signInNextRunAt: computeNextRunAt(nextTrigger, Date.now()),
          }),
      });
      if (!updated) throw new Error("Loop not found");
      if (asked.trigger && input.trigger)
        followTrigger(db, updated.id, asked.trigger, input.trigger);
      if (
        current.pauseReason === "archived" &&
        updated.targetThreadId !== current.targetThreadId
      ) {
        updated =
          setAutomationEnabled(db, {
            projectId: input.projectId,
            automationId: current.id,
            enabled: updated.enabled,
            nextRunAt: updated.nextRunAt,
            pauseReason: null,
            pauseMeta: null,
            retryAt: null,
            lastError: null,
          }) ?? updated;
      }
      if (
        input.execution !== undefined ||
        (input.agent !== undefined &&
          (input.agent.providerId !== undefined ||
            input.agent.model !== undefined ||
            input.agent.agents !== undefined))
      ) {
        clearHolds(current.id);
      }
      if (updated.enabled && (patch.trigger !== undefined || !current.enabled))
        onScheduleChange?.();
      publishAutomationChange(bb, input.projectId, "automations-changed");
      return withMyTimeMark(db, toAutomationResponse(updated));
    },

    handOver(from, to) {
      for (const projectId of new Set(retargetAutomations(db, from, to)))
        publishAutomationChange(bb, projectId, "automations-changed");
    },

    async moveMyTime() {
      try {
        await moveMyTime(bb, db);
      } finally {
        onScheduleChange?.();
      }
    },

    async delete(input) {
      const automation = requireProjectAutomation(db, input);
      if (input.wake && !isWakeEvent(automation))
        throw new Error(
          `${automation.id} is a loop, not a wake event. Nothing was deleted. To delete it, run room-cli loop delete ${automation.id} --project ${automation.projectId} --yes.`,
        );
      deleteAutomation(db, input);
      // Its URL and waiting events go too; the website expires them in 7 days if this fails.
      if (automation.triggerType === "webhook") {
        await bb.sdk.cloudroom
          ?.automations({ action: "unhook", local: automation.id })
          .catch((error: unknown) =>
            bb.log.warn(
              `Webhook URL of deleted loop ${automation.id} not removed: ${errorMessage(error)}`,
            ),
          );
      }
      publishAutomationChange(bb, input.projectId, [
        "automations-changed",
        "automation-runs-changed",
      ]);
      return { ok: true };
    },

    pause(input) {
      const current = requireProjectAutomation(db, input);
      requireCanonicalAutomationForWrite(current, "pause");
      const clearAutoPauseError =
        current.pauseReason === "archived" ||
        current.pauseReason === "failures" ||
        current.pauseReason === "sign_in" ||
        current.pauseReason === "outage";
      const updated = setAutomationEnabled(db, {
        projectId: input.projectId,
        automationId: current.id,
        enabled: false,
        nextRunAt: null,
        pauseReason: null,
        pauseMeta: null,
        retryAt: null,
        ...(clearAutoPauseError ? { lastError: null } : {}),
      });
      if (!updated) throw new Error("Loop not found");
      publishAutomationChange(bb, input.projectId, "automations-changed");
      return withMyTimeMark(db, toAutomationResponse(updated));
    },

    async resume(input) {
      const current = requireProjectAutomation(db, input);
      const canonical = requireCanonicalAutomationForWrite(current, "resume");
      // One try per agent, now: a failure pauses it again at once, not after three more.
      const failing = current.pauseReason === "failures" || current.pauseReason === "sign_in";
      const agents = (canonical.execution.mode === "agent" && canonical.execution.agents?.length) || 1;
      const runsNow = failing && canonical.trigger.triggerType !== "webhook";
      const { trigger } = canonical;
      const now = Date.now();
      validateTrigger(trigger, now);
      if (canonical.execution.mode === "agent" && canonical.execution.backoff?.streak) {
        updateAutomation(db, {
          projectId: input.projectId,
          automationId: current.id,
          patch: {
            execution: {
              ...canonical.execution,
              backoff: { maxMs: canonical.execution.backoff.maxMs, streak: 0 },
            },
          },
        });
      }
      const updated = setAutomationEnabled(db, {
        projectId: input.projectId,
        automationId: current.id,
        enabled: true,
        nextRunAt: runsNow ? now : computeNextRunAt(trigger, now),
        pauseReason: null,
        pauseMeta: null,
        retryAt: null,
        lastError: null,
        consecutiveFailures: failing ? Math.max(0, AUTOMATION_MAX_CONSECUTIVE_FAILURES - agents) : 0,
      });
      if (!updated) throw new Error("Loop not found");
      onScheduleChange?.();
      publishAutomationChange(bb, input.projectId, "automations-changed");
      for (const end = Date.now() + RESUME_WAIT_MS; runsNow && Date.now() < end; ) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const row = db.open ? getAutomation(db, current.id) : null;
        if (row?.pauseReason === "failures" || row?.pauseReason === "sign_in")
          throw new Error(`“${row.name}” failed again and stays paused: ${row.lastError}`);
        // Its run ended well, or the loop changed meanwhile.
        if (!row?.enabled || row.consecutiveFailures === 0) break;
      }
      return withMyTimeMark(db, toAutomationResponse(updated));
    },

    async run(input) {
      const automation = requireProjectAutomation(db, input);
      const { execution } = requireCanonicalAutomationForWrite(
        automation,
        "run",
      );
      const now = Date.now();
      let runExecution = execution;
      if (execution.mode === "agent" && execution.backoff?.streak) {
        runExecution = {
          ...execution,
          backoff: { maxMs: execution.backoff.maxMs, streak: 0 },
        };
        updateAutomation(db, {
          projectId: automation.projectId,
          automationId: automation.id,
          patch: { execution: runExecution },
          keepPauseAge: true,
        });
      }
      const { run, deduped } = createManualRun(db, {
        automationId: automation.id,
        runMode: automation.runMode,
        idempotencyKey: input.idempotencyKey ?? null,
        now,
      });
      if (!deduped) void dispatchRun(automation, run, runExecution);
      return { run: toAutomationRunResponse(run) };
    },

    async runWebhook(input) {
      const automation = getAutomation(db, input.automationId);
      if (automation?.triggerType !== "webhook" || !automation.enabled)
        return false;
      const { execution } = requireCanonicalAutomationForWrite(
        automation,
        "run",
      );
      const key = `webhook:${input.batch}`;
      const attempts = listWebhookAttempts(db, automation.id, key);
      if (attempts.some(tookEvents)) return true;
      if (attempts.some((attempt) => attempt.status === "running"))
        return false;
      const { run, deduped } = createManualRun(db, {
        automationId: automation.id,
        runMode: automation.runMode,
        idempotencyKey:
          attempts.length === 0 ? key : `${key}:${attempts.length + 1}`,
        trigger: "webhook",
        now: Date.now(),
      });
      if (deduped) return false;
      await dispatchRun(automation, run, execution, input.events);
      const settled = getAutomationRun(db, run.id);
      return settled !== null && tookEvents(settled);
    },

    async newWebhookUrl(input) {
      const automation = requireProjectAutomation(db, input);
      if (automation.triggerType !== "webhook")
        throw new Error("Only webhook loops have a URL.");
      return {
        ...toAutomationResponse(automation),
        webhookUrl: await webhookUrl(bb, automation.id),
      };
    },

    runs(input) {
      requireProjectAutomation(db, input);
      const limit = Math.min(input.limit, AUTOMATION_RUNS_LIMIT_MAX);
      const runs = listAutomationRuns(db, {
        automationId: input.automationId,
        limit: limit + 1,
        cursor: parseRunCursor(input.cursor),
      });
      const hasMore = runs.length > limit;
      const page = hasMore ? runs.slice(0, limit) : runs;
      const last = page[page.length - 1];
      return automationRunListResponseSchema.parse({
        runs: page.map(toAutomationRunResponse),
        nextCursor:
          hasMore && last ? encodeRunCursor(last.startedAt, last.id) : null,
      });
    },

    review() {
      return buildReview(bb, db);
    },

    markReviewed(input) {
      setReviewed(db, { ...input, now: Date.now() });
      publishAutomationChange(
        bb,
        REVIEW_SIGNAL_PROJECT,
        "automation-runs-changed",
      );
      return { ok: true };
    },

    async hasReportRun(threadId) {
      const { run, automation } = await findReportRun(threadId);
      return Boolean(run && automation);
    },

    async report(input) {
      const found = await findReportRun(input.threadId);
      const { turn, due, wake } = found;
      let { run, automation } = found;
      if (!run || !automation) {
        // A Cloud loop run's thread that Teleport to Local moved here (#3566): the website, which knows the move,
        // saves its report and applies --next as from its Cloud agent. Any other thread still has nothing to report.
        const moved =
          bb.sdk.cloudroom && !(await signedOut(bb.sdk))
            ? await bb.sdk.cloudroom
                .automations({
                  action: "report",
                  thread: input.threadId,
                  outcome: input.outcome,
                  confidence: input.confidence,
                  reason: input.reason,
                  actions: input.actions,
                  ...(input.nextMs !== undefined ? { next: input.nextMs } : {}),
                })
                .catch((error: unknown) => {
                  if ((error as { status?: unknown } | null)?.status === 404)
                    return null;
                  throw error;
                })
            : null;
        if (!moved?.reported)
          throw new Error(
            "Nothing to report: no loop run is running in this thread, and it is not the thread of one finished loop run.",
          );
        const nextRunAt = Date.parse(moved.next_run_at ?? "");
        return {
          reported: true,
          ...(Number.isFinite(nextRunAt) ? { nextRunAt } : {}),
        };
      }
      if (!bb.sdk.cloudroom || (await signedOut(bb.sdk))) {
        throw new Error(
          "Loop reports need a Cloudroom sign-in; this run's local status is still recorded.",
        );
      }
      if (run.status !== "running") {
        const saved = reportsSchema.parse(
          await bb.sdk.cloudroom.automations({
            action: "reports",
            runs: [run.id],
            threads: [],
          }),
        );
        const before = saved.reports.find((row) => row.thread_id === input.threadId);
        if (before && !wake)
          throw new Error(
            "This loop run already reported from this thread and has finished, so its report stays.",
          );
        // A wake event's "done" never hides its loop's "needs you": it stays on the wake event's own run.
        if (before?.outcome === "needs_you" && ["done", "acted"].includes(input.outcome))
          [run, automation] = [turn!, due!];
      }
      if (input.nextMs !== undefined) {
        if (automation.triggerType !== "schedule") {
          throw new Error("--next only applies to scheduled (--cron) loops.");
        }
        if (
          !Number.isFinite(input.nextMs) ||
          input.nextMs < MIN_LOCAL_NEXT_MS ||
          input.nextMs > MAX_LOCAL_PACING_MS
        ) {
          throw new Error("Use --next between 1m and 30d (for example 15m or 24h).");
        }
      }
      // Reports for one run that overlap can save in either order, so neither recovers its run (#4020).
      const upload = { overlapped: false };
      const flying = uploads.get(run.id) ?? new Set<{ overlapped: boolean }>();
      for (const other of flying) other.overlapped = upload.overlapped = true;
      uploads.set(run.id, flying.add(upload));
      await bb.sdk.cloudroom.automations({
        action: "report",
        local: automation.id,
        run: run.id,
        thread: input.threadId,
        name: automation.name,
        started_at: new Date(run.startedAt).toISOString(),
        outcome: input.outcome,
        confidence: input.confidence,
        reason: input.reason,
        actions: input.actions,
      }).finally(() => {
        flying.delete(upload);
        if (!flying.size) uploads.delete(run.id);
      });
      // Self-pacing (ADR 20261203-111112): one-shot --next override and/or opt-in --backoff streak update.
      // Ignore stale reports from older runs so they never move the current schedule or streak.
      let pacedNextRunAt: number | undefined;
      const decoded = decodeAutomationRow(automation).automation;
      const latestRun = listAutomationRuns(db, { automationId: automation.id, limit: 1 })[0];
      if (
        !("problem" in decoded) &&
        decoded.enabled &&
        decoded.trigger.triggerType === "schedule" &&
        (!latestRun || latestRun.id === run.id)
      ) {
        const now = Date.now();
        const outcome = input.outcome.replace(/-/g, "_");
        const exec = decoded.execution.mode === "agent" ? decoded.execution : null;
        let streak = exec?.backoff?.streak ?? 0;
        let nextExec: AutomationExecution | undefined;
        if (exec?.backoff) {
          if (outcome === "done") {
            if (exec.backoff.lastRun !== run.id) {
              streak += 1;
              nextExec = {
                ...exec,
                backoff: { maxMs: exec.backoff.maxMs, streak, lastRun: run.id },
              };
            }
          } else if (outcome === "acted" || outcome === "needs_you") {
            streak = 0;
            if (exec.backoff.streak || exec.backoff.lastRun) {
              nextExec = { ...exec, backoff: { maxMs: exec.backoff.maxMs, streak: 0 } };
            }
          }
        }
        if (input.nextMs !== undefined) {
          pacedNextRunAt = now + input.nextMs;
        } else if (exec?.backoff && outcome === "done" && streak >= LOCAL_BACKOFF_AFTER) {
          const t1 = computeNextRecurringTime(decoded.trigger, now);
          const t2 = t1 !== null ? computeNextRecurringTime(decoded.trigger, t1) : null;
          if (t1 !== null && t2 !== null) {
            const baseGap = Math.max(t2 - t1, 60_000);
            const gap = Math.min(
              baseGap * 2 ** (streak - LOCAL_BACKOFF_AFTER + 1),
              exec.backoff.maxMs,
            );
            pacedNextRunAt = Math.max(t1, now + gap);
          }
        }
        if (nextExec !== undefined || pacedNextRunAt !== undefined) {
          updateAutomation(db, {
            projectId: automation.projectId,
            automationId: automation.id,
            patch: {
              ...(nextExec ? { execution: nextExec } : {}),
              ...(pacedNextRunAt !== undefined ? { nextRunAt: pacedNextRunAt } : {}),
            },
            keepPauseAge: true,
          });
          if (pacedNextRunAt !== undefined) onScheduleChange?.();
          publishAutomationChange(bb, automation.projectId, "automations-changed");
        }
      }
      // A running run its agent reports failed stays running, tagged, so its turn's end closes it failed and it
      // counts toward the pause (#4299). Not a one-time loop's: it has no streak, and only a success cleans it up.
      // A failed run's thread that came back to report did the run's work, so the run gets no retry, unless it
      // reports that it failed (#1443). A skipped agent run, such as a plan limit's that a retry resumed, takes its
      // report's outcome, so Review shows it (#2763).
      const failure = `Reported failed: ${input.reason.trim()}`.slice(0, 500);
      if (!upload.overlapped && automation.triggerType !== "once")
        markRunReport(db, run.id, input.outcome === "failed" ? failure : null);
      if (
        // Its current status: the run can fail, as on thread.start, while the report uploads.
        (input.outcome !== "failed" &&
          !upload.overlapped &&
          recoverFailedRun(db, run.id, Date.now(), {
            keepNext: pacedNextRunAt !== undefined,
          })) ||
        (run.status === "skipped" &&
          settleSkippedRun(
            db,
            run,
            input.outcome === "failed"
              ? { status: "failed", error: failure }
              : { status: "succeeded" },
            Date.now(),
          ))
      ) {
        onScheduleChange?.();
        publishAutomationChange(bb, automation.projectId, [
          "automations-changed",
          "automation-runs-changed",
        ]);
        // A failure that paused the loop drops its --next.
        if (
          pacedNextRunAt !== undefined &&
          !getAutomation(db, automation.id)?.enabled
        )
          pacedNextRunAt = undefined;
      }
      if (run.status !== "running")
        publishAutomationChange(
          bb,
          REVIEW_SIGNAL_PROJECT,
          "automation-runs-changed",
        );
      return {
        reported: true,
        ...(pacedNextRunAt !== undefined ? { nextRunAt: pacedNextRunAt } : {}),
      };
    },

    linkThread(input) {
      const automation = linkRunThread(db, { ...input, now: Date.now() });
      if (automation) {
        publishAutomationChange(
          bb,
          automation.projectId,
          "automation-runs-changed",
        );
      }
      return { linked: automation !== null };
    },
  };
}
