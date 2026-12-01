import { defineRpcContract, type PluginSettingDescriptors } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export const WORKFLOW_REALTIME_CHANNEL = "workflow-runs";
export const WORKFLOW_PANEL_ID = "workflow-run";

export const WORKFLOW_CALL_CACHE_VERSION = "workflow-call-cache-v1" as const;
export const WORKER_PROMPT_VERSION = "workflow-worker-prompt-v2" as const;
export const RESULT_PROTOCOL_VERSION = "workflow-result-protocol-v1" as const;
export const MAX_REPAIR_ATTEMPTS = 2;

export interface WorkflowPhaseSpec {
  title: string;
  detail?: string;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  phases: readonly WorkflowPhaseSpec[];
  argsSchema?: JsonObject;
  resultSchema?: JsonObject;
}

export interface ParsedScript {
  meta: WorkflowMeta;
  body: string;
}

export interface AgentCallOptions {
  label?: string;
  title?: string;
  provider?: string;
  model?: string;
  reasoningLevel?: string;
  permissionMode?: string;
  outputSchema?: JsonObject;
  schema?: JsonObject;
  phase?: string;
}

export interface WorkflowBudgetSnapshot {
  agentCalls: number;
  activeAgents: number;
  queuedAgents: number;
  maxAgentCalls: number;
  maxConcurrentAgents: number;
  totalTokens: null;
}

const intRange = (label: string, min: number, max: number) =>
  z.number().int(`${label} must be a whole number`).min(min, `${label} must be ${min}-${max}`).max(max, `${label} must be ${min}-${max}`);

export const workflowSettingsSchema = z.object({
  maxActiveRuns: intRange("Maximum active runs", 1, 32),
  maxConcurrentAgents: intRange("Per-run agent concurrency", 1, 64),
  maxAgentCalls: intRange("Maximum agent calls", 1, 1_000),
  totalRunTimeoutMs: intRange("Total run timeout", 60_000, 604_800_000),
  retentionDays: intRange("Retention days", 1, 3_650),
  maxNotificationBytes: intRange("Maximum notification bytes", 1_024, 262_144),
});

export type WorkflowSettings = z.infer<typeof workflowSettingsSchema>;

export const DEFAULT_SETTINGS: WorkflowSettings = {
  maxActiveRuns: 4,
  maxConcurrentAgents: 8,
  maxAgentCalls: 100,
  totalRunTimeoutMs: 86_400_000,
  retentionDays: 7,
  maxNotificationBytes: 16_384,
};

export const SETTING_DESCRIPTORS = {
  maxActiveRuns: {
    type: "number",
    label: "Maximum active runs",
    description: "Concurrent workflow runs across the plugin (1-32).",
    experimental_schema: workflowSettingsSchema.shape.maxActiveRuns,
    default: DEFAULT_SETTINGS.maxActiveRuns,
  },
  maxConcurrentAgents: {
    type: "number",
    label: "Per-run agent concurrency",
    description: "Agent calls that one workflow may run concurrently (1-64).",
    experimental_schema: workflowSettingsSchema.shape.maxConcurrentAgents,
    default: DEFAULT_SETTINGS.maxConcurrentAgents,
  },
  maxAgentCalls: {
    type: "number",
    label: "Maximum agent calls",
    description: "Agent calls allowed during one workflow run (1-1000).",
    experimental_schema: workflowSettingsSchema.shape.maxAgentCalls,
    default: DEFAULT_SETTINGS.maxAgentCalls,
  },
  totalRunTimeoutMs: {
    type: "number",
    label: "Total run timeout (milliseconds)",
    description: "Fail a workflow after this duration in milliseconds (60000-604800000).",
    experimental_schema: workflowSettingsSchema.shape.totalRunTimeoutMs,
    default: DEFAULT_SETTINGS.totalRunTimeoutMs,
  },
  retentionDays: {
    type: "number",
    label: "Retention (days)",
    description: "Days to retain completed workflow data (1-3650).",
    experimental_schema: workflowSettingsSchema.shape.retentionDays,
    default: DEFAULT_SETTINGS.retentionDays,
  },
  maxNotificationBytes: {
    type: "number",
    label: "Maximum notification bytes",
    description: "Maximum UTF-8 size of a completion notification (1024-262144).",
    experimental_schema: workflowSettingsSchema.shape.maxNotificationBytes,
    default: DEFAULT_SETTINGS.maxNotificationBytes,
  },
} as const satisfies PluginSettingDescriptors;

const runStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);

export const callViewSchema = z
  .object({
    id: z.string(),
    index: z.number().int().nonnegative(),
    label: z.string(),
    phase: z.string().nullable(),
    status: runStatusSchema,
    provider: z.string(),
    model: z.string(),
    reasoningLevel: z.string(),
    cached: z.boolean(),
    childThreadId: z.string().nullable(),
    providerRetryAttempts: z.number().int().nonnegative(),
    repairAttempts: z.number().int().nonnegative(),
    error: z.string().nullable(),
    createdAt: z.number(),
    startedAt: z.number().nullable(),
    finishedAt: z.number().nullable(),
  })
  .strict();

export const phaseViewSchema = z
  .object({
    title: z.string(),
    detail: z.string().nullable(),
    calls: z.array(callViewSchema),
  })
  .strict();

export const runViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    status: runStatusSchema,
    currentPhase: z.string().nullable(),
    phases: z.array(phaseViewSchema),
    unphasedCalls: z.array(callViewSchema),
    resultAvailable: z.boolean(),
    error: z.string().nullable(),
    createdAt: z.number(),
    startedAt: z.number().nullable(),
    finishedAt: z.number().nullable(),
  })
  .strict();

export const workflowUiRpcContract = defineRpcContract({
  workflowActiveRuns: {
    input: z.object({ threadId: z.string().trim().min(1) }).strict(),
    output: z.object({ runs: z.array(runViewSchema) }).strict(),
  },
  workflowRunView: {
    input: z.object({ threadId: z.string().trim().min(1), runId: z.string().trim().min(1).nullable().default(null) }).strict(),
    output: z.object({ run: runViewSchema.nullable() }).strict(),
  },
  workflowStopRun: {
    input: z.object({ threadId: z.string().trim().min(1), runId: z.string().trim().min(1) }).strict(),
    output: z.object({ stopped: z.boolean(), run: runViewSchema }).strict(),
  },
});

export type WorkflowCallView = z.infer<typeof callViewSchema>;
export type WorkflowRunView = z.infer<typeof runViewSchema>;

export function coerceJsonValue(val: unknown, label = "value"): JsonValue {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean" || typeof val === "string") return val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) throw new Error(`${label} contains non-finite number`);
    return val;
  }
  if (Array.isArray(val)) return val.map((item, i) => coerceJsonValue(item, `${label}[${i}]`));
  if (typeof val === "object") {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) out[k] = coerceJsonValue(v, `${label}.${k}`);
    }
    return out;
  }
  throw new Error(`${label} must be JSON-serializable`);
}

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k]!)}`).join(",")}}`;
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n...[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > budget) {
    end = Math.floor(end * 0.85);
  }
  return `${text.slice(0, end)}${suffix}`;
}
