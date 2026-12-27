import {
  clientTurnRequestIdSchema,
  dynamicToolSchema,
  instructionModeSchema,
  promptInputSchema,
} from "@cloudroom/domain";
import { z } from "zod";
import { bridgeExecutionOptionsSchema } from "./execution-options.js";

export const BRIDGE_REQUEST_METHODS = {
  initialize: "initialize",
  modelList: "model/list",
  providerHealth: "provider/health",
  providerUsage: "provider/usage",
  providerInstallationStatus: "provider/installation/status",
  providerInstallationRun: "provider/installation/run",
  threadStart: "thread/start",
  threadResume: "thread/resume",
  threadFork: "thread/fork",
  threadStop: "thread/stop",
  threadDiscard: "thread/discard",
  threadNameSet: "thread/name/set",
  threadArchive: "thread/archive",
  threadUnarchive: "thread/unarchive",
  threadGoalClear: "thread/goal/clear",
  threadGoalSet: "thread/goal/set",
  turnStart: "turn/start",
  turnSteer: "turn/steer",
  skillsConfigure: "skills/configure",
} as const;

const nonEmptyText = () => z.string().min(1);

const baseSessionShape = {
  threadId: nonEmptyText(),
  cwd: nonEmptyText(),
  options: bridgeExecutionOptionsSchema,
  dynamicTools: z.array(dynamicToolSchema).optional(),
  disallowedTools: z.array(nonEmptyText()).optional(),
  instructionMode: instructionModeSchema,
};

const baseThreadRefSchema = z
  .object({
    threadId: nonEmptyText(),
    providerThreadId: nonEmptyText(),
  })
  .passthrough();

const baseTurnInputShape = {
  threadId: nonEmptyText(),
  providerThreadId: nonEmptyText(),
  input: z.array(promptInputSchema),
  clientRequestId: clientTurnRequestIdSchema,
  options: bridgeExecutionOptionsSchema,
};

export const modelListParamsSchema = z
  .object({
    cwd: nonEmptyText().optional(),
    /** Bypasses any cached model catalog inside the bridge. */
    fresh: z.boolean().optional(),
    /** Environment overrides for model discovery; an empty string unsets the variable. */
    env: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const threadStartParamsSchema = z
  .object({
    ...baseSessionShape,
    input: z.array(promptInputSchema).optional(),
    /** Native session replaced when starting a fresh session for an edited message. */
    replacesProviderThreadId: nonEmptyText().optional(),
  })
  .passthrough();

export const threadResumeParamsSchema = z
  .object({
    ...baseSessionShape,
    providerThreadId: nonEmptyText(),
  })
  .passthrough();

export const threadForkParamsSchema = z
  .object({
    ...baseSessionShape,
    sourceProviderThreadId: nonEmptyText(),
    sourceProviderCheckpointId: nonEmptyText().optional(),
    /** Native session replaced when forking for an edited message. */
    replacesProviderThreadId: nonEmptyText().optional(),
  })
  .passthrough();

export const threadStopParamsSchema = z
  .object({
    threadId: nonEmptyText(),
    providerThreadId: nonEmptyText(),
    intent: z.enum(["interrupt", "release"]),
    activeTurnId: nonEmptyText().nullable(),
    /** Allows the bridge to keep an idle provider session warm and reply with `sessionKept: true`. */
    keepSession: z.boolean().optional(),
  })
  .passthrough();

export const threadDiscardParamsSchema = baseThreadRefSchema;
export const threadArchiveParamsSchema = baseThreadRefSchema;
export const threadUnarchiveParamsSchema = baseThreadRefSchema;
export const threadGoalClearParamsSchema = baseThreadRefSchema;

/** Updates or toggles the provider's durable goal state; callers supply at least one field. */
export const threadGoalSetParamsSchema = baseThreadRefSchema.extend({
  status: z.enum(["active", "paused"]).optional(),
  objective: nonEmptyText().optional(),
});

export const threadNameSetParamsSchema = z
  .object({
    threadId: nonEmptyText(),
    providerThreadId: nonEmptyText(),
    title: nonEmptyText(),
  })
  .passthrough();

export const turnStartParamsSchema = z.object(baseTurnInputShape).passthrough();

export const turnSteerParamsSchema = z
  .object({
    ...baseTurnInputShape,
    expectedTurnId: nonEmptyText(),
    interrupt: z.boolean().optional(),
  })
  .passthrough();

const configuredSkillEntrySchema = z
  .object({
    name: nonEmptyText(),
    description: z.string(),
  })
  .passthrough();

export const skillsConfigureRootSchema = z
  .object({
    id: nonEmptyText(),
    path: nonEmptyText(),
    skills: z.array(configuredSkillEntrySchema),
  })
  .passthrough();

export type SkillsConfigureRoot = z.infer<typeof skillsConfigureRootSchema>;

export const skillsConfigureParamsSchema = z
  .object({
    roots: z.array(skillsConfigureRootSchema),
  })
  .passthrough();

export const threadIdentityResultSchema = z
  .object({
    providerThreadId: nonEmptyText(),
    sessionRestorable: z.boolean().optional(),
  })
  .passthrough();
