import { z } from "zod";
import {
  AUTOMATION_IDEMPOTENCY_KEY_MAX_LENGTH,
  AUTOMATION_NAME_MAX_LENGTH,
  AUTOMATION_RUNS_LIMIT_DEFAULT,
  AUTOMATION_RUNS_LIMIT_MAX,
  AUTOMATION_SCRIPT_FILE_MAX_LENGTH,
  AUTOMATION_SCRIPT_MAX_LENGTH,
  AUTOMATION_SCRIPT_TIMEOUT_DEFAULT_MS,
  AUTOMATION_SCRIPT_TIMEOUT_MAX_MS,
  INTERVAL_SECONDS_MAX,
  INTERVAL_SECONDS_MIN,
  SCHEDULE_CRON_MAX_LENGTH,
  SCHEDULE_TIMEZONE_MAX_LENGTH,
} from "./limits.js";

export {
  AUTOMATION_RUNS_LIMIT_MAX,
  AUTOMATION_SCRIPT_TIMEOUT_DEFAULT_MS,
  AUTOMATION_SCRIPT_TIMEOUT_MAX_MS,
  INTERVAL_SECONDS_MAX,
  INTERVAL_SECONDS_MIN,
} from "./limits.js";

export const permissionModeSchema = z.enum(["accept-edits", "auto", "full"]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;
export const reasoningLevelSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
  "persistent",
]);
export type ReasoningLevel = z.infer<typeof reasoningLevelSchema>;
export const serviceTierSchema = z.enum(["default", "fast", "ultrafast"]);
export type ServiceTier = z.infer<typeof serviceTierSchema>;

export const unmanagedBranchSpecSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), name: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("new"), baseBranch: z.string().min(1) }).strict(),
]);

export const workspaceArgsSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("unmanaged"),
      path: z.string().min(1).nullable(),
      branch: unmanagedBranchSpecSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("managed-worktree"),
      baseBranch: z.discriminatedUnion("kind", [
        z
          .object({ kind: z.literal("named"), name: z.string().min(1) })
          .strict(),
        z.object({ kind: z.literal("default") }).strict(),
      ]),
    })
    .strict(),
  z.object({ type: z.literal("personal") }).strict(),
]);

export const reuseEnvironmentSchema = z
  .object({
    type: z.literal("reuse"),
    environmentId: z.string().min(1),
  })
  .strict();

export const hostEnvironmentSchema = z
  .object({
    type: z.literal("host"),
    hostId: z.string().min(1).optional(),
    workspace: workspaceArgsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.workspace.type !== "personal" && value.hostId === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "hostId is required unless workspace.type is personal",
        path: ["hostId"],
      });
    }
  });

export const projectDefaultEnvironmentSchema = z
  .object({ type: z.literal("project-default") })
  .strict();

export const agentEnvironmentSchema = z.discriminatedUnion("type", [
  reuseEnvironmentSchema,
  hostEnvironmentSchema,
  projectDefaultEnvironmentSchema,
]);
export type AgentEnvironment = z.infer<typeof agentEnvironmentSchema>;

export const automationOriginSchema = z.enum(["human", "app", "agent"]);
export type AutomationOrigin = z.infer<typeof automationOriginSchema>;
export const automationRunModeSchema = z.enum(["agent", "script"]);
export type AutomationRunMode = z.infer<typeof automationRunModeSchema>;
export const automationRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "skipped",
]);
export type AutomationRunStatus = z.infer<typeof automationRunStatusSchema>;
// "reported": its agent ran `room-cli loop report --outcome failed` (#4299).
export const automationFailureKindSchema = z.enum([
  "refused",
  "unavailable",
  "reported",
]);
export type AutomationFailureKind = z.infer<typeof automationFailureKindSchema>;
export const automationPauseReasonSchema = z.enum([
  "failures",
  "sign_in",
  "archived",
  "outage",
  "project_deleted",
  "thread_deleted",
]);
export type AutomationPauseReason = z.infer<typeof automationPauseReasonSchema>;
export const automationPauseSchema = z
  .object({
    reason: automationPauseReasonSchema,
    failures: z.number().int().min(0).optional(),
    providerId: z.string().min(1).optional(),
    retryAt: z.number().int().nullable().optional(),
  })
  .strict();
export type AutomationPause = z.infer<typeof automationPauseSchema>;
export const automationRunTriggerSchema = z.enum([
  "schedule",
  "manual",
  "webhook",
]);
export type AutomationRunTrigger = z.infer<typeof automationRunTriggerSchema>;
export const automationScriptInterpreterSchema = z.enum([
  "bash",
  "sh",
  "node",
  "python3",
]);
export type AutomationScriptInterpreter = z.infer<
  typeof automationScriptInterpreterSchema
>;

const automationScheduleTriggerSchema = z
  .object({
    triggerType: z.literal("schedule"),
    cron: z.string().min(1).max(SCHEDULE_CRON_MAX_LENGTH),
    timezone: z.string().min(1).max(SCHEDULE_TIMEZONE_MAX_LENGTH),
  })
  .strict();
const automationIntervalTriggerSchema = z
  .object({
    triggerType: z.literal("interval"),
    intervalSeconds: z
      .number()
      .int()
      .min(INTERVAL_SECONDS_MIN)
      .max(INTERVAL_SECONDS_MAX),
  })
  .strict();
const automationOnceTriggerSchema = z
  .object({
    triggerType: z.literal("once"),
    runAt: z.number().int().positive(),
  })
  .strict();
// Runs when its secret URL gets a POST (ADR 0262). The website holds the URL and the events; this Mac pulls them.
const automationWebhookTriggerSchema = z
  .object({ triggerType: z.literal("webhook") })
  .strict();
export const automationTriggerSchema = z.discriminatedUnion("triggerType", [
  automationScheduleTriggerSchema,
  automationIntervalTriggerSchema,
  automationOnceTriggerSchema,
  automationWebhookTriggerSchema,
]);
export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;

/** One of a loop's agents that take turns: run N uses agent N of the list, round and round (docs/scopes/loops.md). */
export const loopAgentSchema = z
  .object({
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: reasoningLevelSchema.optional(),
    serviceTier: serviceTierSchema.optional(),
  })
  .strict();
export const MAX_LOOP_AGENTS = 8;
export type LoopAgentInput = z.infer<typeof loopAgentSchema>;

/** Opt-in git change gate (--if-changed, ADR 20261203-111112). */
const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const GIT_SHA_RE = /^[a-f0-9]{40}$/i;
export const loopIfChangedSchema = z
  .object({
    branch: z
      .string()
      .min(1)
      .max(200)
      .refine(
        (b) =>
          SAFE_GIT_BRANCH_RE.test(b) &&
          !b.startsWith("-") &&
          !b.includes("..") &&
          !b.endsWith("/") &&
          !b.endsWith(".lock"),
        "Invalid git branch name",
      )
      .optional(),
    lastSha: z.string().regex(GIT_SHA_RE, "Invalid git commit SHA").optional(),
  })
  .strict();
export type LoopIfChanged = z.infer<typeof loopIfChangedSchema>;

/** Opt-in quiet-streak backoff (--backoff, ADR 20261203-111112). */
export const loopBackoffSchema = z
  .object({
    maxMs: z.number().int().positive(),
    streak: z.number().int().min(0).optional(),
    lastRun: z.string().min(1).optional(),
  })
  .strict();
export type LoopBackoff = z.infer<typeof loopBackoffSchema>;

const automationAgentExecutionSchema = z
  .object({
    mode: z.literal("agent"),
    prompt: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: reasoningLevelSchema.default("medium"),
    serviceTier: serviceTierSchema.optional(),
    permissionMode: permissionModeSchema,
    environment: agentEnvironmentSchema,
    targetThreadId: z.string().min(1).optional(),
    /** Two or more agents that take turns; providerId, model and reasoningLevel above are the first's. */
    agents: z.array(loopAgentSchema).min(2).max(MAX_LOOP_AGENTS).optional(),
    /** Keeps the exact model. Without it each run takes the newest of its family (ADR 20261214-222358). */
    pinModel: z.literal(true).optional(),
    /** Keeps at most one pinned thread for this fresh-thread loop (--single-pin). */
    singlePin: z.literal(true).optional(),
    /** Off: at its agent's plan limit this loop waits instead of falling back (docs/scopes/loop-fallback.md). */
    fallback: z.literal(false).optional(),
    /** While a fallback agent has the loop's own thread: that agent's provider, and the agent the thread goes back to. */
    moved: z.object({ to: z.string(), from: loopAgentSchema }).strict().optional(),
    ifChanged: loopIfChangedSchema.optional(),
    backoff: loopBackoffSchema.optional(),
  })
  .strict();

const automationScriptExecutionSchema = z
  .object({
    mode: z.literal("script"),
    script: z.string().min(1).max(AUTOMATION_SCRIPT_MAX_LENGTH).optional(),
    scriptFile: z
      .string()
      .min(1)
      .max(AUTOMATION_SCRIPT_FILE_MAX_LENGTH)
      .optional(),
    interpreter: automationScriptInterpreterSchema.optional(),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(AUTOMATION_SCRIPT_TIMEOUT_MAX_MS)
      .default(AUTOMATION_SCRIPT_TIMEOUT_DEFAULT_MS),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const automationExecutionSchema = z.discriminatedUnion("mode", [
  automationAgentExecutionSchema,
  automationScriptExecutionSchema,
]);
export type AutomationExecution = z.infer<typeof automationExecutionSchema>;

const legacyEmptyPromptAgentExecutionSchema =
  automationAgentExecutionSchema.extend({ prompt: z.literal("") });
export const repairableAutomationExecutionSchema = z.union([
  automationExecutionSchema,
  legacyEmptyPromptAgentExecutionSchema,
]);

function requireCreateScriptSource(
  exec: z.infer<typeof automationExecutionSchema>,
  ctx: z.RefinementCtx,
): void {
  if (exec.mode === "script" && exec.script === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "script content is required",
      path: ["script"],
    });
  }
}

const automationCreateExecutionRequestSchema =
  automationExecutionSchema.superRefine(requireCreateScriptSource);

const automationResponseExecutionSchema = automationExecutionSchema;

const agentExecutionTargetSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("target-thread"),
      threadId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("environment"),
      environment: agentEnvironmentSchema,
    })
    .strict(),
]);

const agentExecutionUpdateSchema = z
  .object({
    prompt: z.string().min(1).optional(),
    providerId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    reasoningLevel: reasoningLevelSchema.optional(),
    serviceTier: serviceTierSchema.nullable().optional(),
    permissionMode: permissionModeSchema.optional(),
    target: agentExecutionTargetSchema.optional(),
    /** A new list of agents that take turns; one agent ends the turns, and so does changing the agent alone. */
    agents: z.array(loopAgentSchema).min(1).max(MAX_LOOP_AGENTS).optional(),
    pinModel: z.boolean().optional(),
    singlePin: z.boolean().optional(),
    fallback: z.boolean().optional(),
    ifChanged: loopIfChangedSchema.nullable().optional(),
    backoff: loopBackoffSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.agents !== undefined ||
      value.prompt !== undefined ||
      value.providerId !== undefined ||
      value.model !== undefined ||
      value.reasoningLevel !== undefined ||
      value.serviceTier !== undefined ||
      value.permissionMode !== undefined ||
      value.target !== undefined ||
      value.pinModel !== undefined ||
      value.singlePin !== undefined ||
      value.fallback !== undefined ||
      value.ifChanged !== undefined ||
      value.backoff !== undefined,
    { message: "at least one agent execution field is required" },
  );
export type AgentExecutionUpdate = z.infer<typeof agentExecutionUpdateSchema>;

/** P1-P4: how much a loop matters (docs/scopes/loops.md, Priority groups). */
export const loopPrioritySchema = z.number().int().min(1).max(4);
export type LoopPriority = 1 | 2 | 3 | 4;
export const DEFAULT_LOOP_PRIORITY: LoopPriority = 3;

export const automationResponseSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    priority: loopPrioritySchema,
    trigger: automationTriggerSchema,
    execution: automationResponseExecutionSchema,
    origin: automationOriginSchema,
    createdByThreadId: z.string().min(1).nullable(),
    nextRunAt: z.number().nullable(),
    lastRunAt: z.number().nullable(),
    runCount: z.number().int().min(0),
    lastRunStatus: automationRunStatusSchema.nullable(),
    lastRunThreadId: z.string().min(1).nullable(),
    lastError: z.string().nullable(),
    pause: automationPauseSchema.nullable().optional(),
    /** Why a due loop hasn't started yet (#4321): the scheduler's last sweep, never stored. */
    waitingReason: z.string().optional(),
    /** Its schedule moves with the user's time zone (my-time.ts). */
    myTime: z.literal(true).optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    /** A webhook loop's secret URL, only when it is created or replaced: the website keeps just its hash. */
    webhookUrl: z.string().url().optional(),
  })
  .strict();
export type AutomationResponse = z.infer<typeof automationResponseSchema>;

export const legacyEmptyPromptAutomationResponseSchema =
  automationResponseSchema.extend({
    execution: legacyEmptyPromptAgentExecutionSchema,
  });
export type LegacyEmptyPromptAutomationResponse = z.infer<
  typeof legacyEmptyPromptAutomationResponseSchema
>;

const invalidStoredAutomationReadProblemSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    name: z.string(),
    problem: z.literal("invalid-stored-data"),
  })
  .strict();
export const missingAgentPromptAutomationReadProblemSchema =
  legacyEmptyPromptAutomationResponseSchema.extend({
    problem: z.literal("missing-agent-prompt"),
  });
export const automationReadProblemSchema = z.discriminatedUnion("problem", [
  missingAgentPromptAutomationReadProblemSchema,
  invalidStoredAutomationReadProblemSchema,
]);
export type AutomationReadProblem = z.infer<typeof automationReadProblemSchema>;
export const automationReadResultSchema = z.union([
  automationResponseSchema,
  automationReadProblemSchema,
]);
export type AutomationReadResult = z.infer<typeof automationReadResultSchema>;

export const automationRunResponseSchema = z
  .object({
    id: z.string(),
    automationId: z.string(),
    runMode: automationRunModeSchema,
    threadId: z.string().min(1).nullable(),
    status: automationRunStatusSchema,
    trigger: automationRunTriggerSchema,
    skipReason: z.string().nullable(),
    error: z.string().nullable(),
    output: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    scheduledFor: z.number(),
    startedAt: z.number(),
    finishedAt: z.number().nullable(),
  })
  .strict();
export type AutomationRunResponse = z.infer<typeof automationRunResponseSchema>;

export const projectAutomationInputSchema = z
  .object({
    projectId: z.string().min(1),
    automationId: z.string().min(1),
  })
  .strict();

export const listAutomationsInputSchema = z
  .object({ projectId: z.string().min(1) })
  .strict();

export const createAutomationInputSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().min(1).max(AUTOMATION_NAME_MAX_LENGTH),
    enabled: z.boolean().default(true),
    trigger: automationTriggerSchema,
    execution: automationCreateExecutionRequestSchema,
    origin: automationOriginSchema,
    createdByThreadId: z.string().min(1).optional(),
    priority: loopPrioritySchema.optional(),
  })
  .strict();
export type CreateAutomationInput = z.input<typeof createAutomationInputSchema>;
export type ResolvedCreateAutomationInput = z.output<
  typeof createAutomationInputSchema
>;

export const updateAutomationInputSchema = z
  .object({
    projectId: z.string().min(1),
    automationId: z.string().min(1),
    name: z.string().min(1).max(AUTOMATION_NAME_MAX_LENGTH).optional(),
    trigger: automationTriggerSchema.optional(),
    execution: automationExecutionSchema.optional(),
    agent: agentExecutionUpdateSchema.optional(),
    priority: loopPrioritySchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.trigger !== undefined ||
      value.execution !== undefined ||
      value.agent !== undefined ||
      value.priority !== undefined,
    { message: "at least one field is required" },
  )
  .refine(
    (value) => value.execution === undefined || value.agent === undefined,
    {
      message: "execution and agent updates cannot be combined",
    },
  );
export type UpdateAutomationInput = z.infer<typeof updateAutomationInputSchema>;

export const runAutomationInputSchema = projectAutomationInputSchema
  .extend({
    idempotencyKey: z
      .string()
      .min(1)
      .max(AUTOMATION_IDEMPOTENCY_KEY_MAX_LENGTH)
      .optional(),
  })
  .strict();
export type RunAutomationInput = z.infer<typeof runAutomationInputSchema>;

export const automationRunsInputSchema = projectAutomationInputSchema
  .extend({
    limit: z
      .number()
      .int()
      .positive()
      .max(AUTOMATION_RUNS_LIMIT_MAX)
      .default(AUTOMATION_RUNS_LIMIT_DEFAULT),
    cursor: z.string().min(1).optional(),
  })
  .strict();
export type ResolvedAutomationRunsInput = z.output<
  typeof automationRunsInputSchema
>;

export const automationListResponseSchema = z.array(automationReadResultSchema);
export type AutomationListResponse = z.infer<
  typeof automationListResponseSchema
>;

export const automationRunListResponseSchema = z
  .object({
    runs: z.array(automationRunResponseSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type AutomationRunListResponse = z.infer<
  typeof automationRunListResponseSchema
>;

export const automationRunRpcResponseSchema = z
  .object({ run: automationRunResponseSchema })
  .strict();
export type AutomationRunRpcResponse = z.infer<
  typeof automationRunRpcResponseSchema
>;

export const automationAgentSummarySchema = z
  .object({
    providerId: z.string().nullable(),
    model: z.string().nullable(),
    reasoningLevel: z.string().nullable(),
  })
  .strict();
export type AutomationAgentSummary = z.infer<
  typeof automationAgentSummarySchema
>;

const automationsOverviewEntrySchema = z
  .object({
    automation: automationReadResultSchema,
    project: z.object({ id: z.string(), name: z.string() }).strict(),
    scriptAgents: z.array(automationAgentSummarySchema).optional(),
  })
  .strict();
export const automationsOverviewResponseSchema = z
  .object({ automations: z.array(automationsOverviewEntrySchema) })
  .strict();
export type AutomationsOverviewResponse = z.infer<
  typeof automationsOverviewResponseSchema
>;

export const reviewItemStatusSchema = z.enum([
  "running",
  "needs-you",
  "done",
  "failed",
]);
export type ReviewItemStatus = z.infer<typeof reviewItemStatusSchema>;

export const reviewItemSchema = z
  .object({
    id: z.string(),
    at: z.number(),
    loop: z
      .object({
        id: z.string().nullable(),
        name: z.string(),
        projectId: z.string(),
        projectName: z.string(),
        cloud: z.boolean(),
      })
      .strict(),
    status: reviewItemStatusSchema,
    title: z.string(),
    report: z.string().nullable(),
    threadId: z.string().nullable(),
    reviewedAt: z.number().nullable(),
  })
  .strict();
export type ReviewItem = z.infer<typeof reviewItemSchema>;

export const reviewResponseSchema = z
  .object({
    items: z.array(reviewItemSchema),
    toReview: z.number().int().min(0),
  })
  .strict();
export type ReviewResponse = z.infer<typeof reviewResponseSchema>;

export const reviewMarkInputSchema = z
  .object({
    itemIds: z.array(z.string().min(1).max(200)).min(1).max(500),
    reviewed: z.boolean(),
  })
  .strict();

export const linkThreadInputSchema = z
  .object({
    runId: z.string().min(1).max(100),
    threadId: z.string().min(1).max(100),
  })
  .strict();

/** One `workflow_scan` usage event (docs/scopes/workflow-scan.md#tracking). */
export type TrackScan = (
  action: "viewed" | "upgrade_clicked" | "started" | "start_failed" | "reading" | "patterns" | "loop_created",
  properties?: Record<string, string | number | boolean | null>,
) => void;
