import {
  bridgeRequestEnvelopeSchema,
  dynamicToolSchema,
  initializeParamsSchema,
  instructionModeValues,
  modelListParamsSchema,
  permissionEscalationValues,
  providerInstallationRunParamsSchema,
  providerMaintenanceParamsSchema,
  reasoningLevelSchema,
  runtimePermissionScopeValues,
  skillsConfigureParamsSchema,
  threadDiscardParamsSchema as canonicalThreadDiscardParamsSchema,
  threadForkParamsSchema as canonicalThreadForkParamsSchema,
  threadResumeParamsSchema as canonicalThreadResumeParamsSchema,
  threadStartParamsSchema as canonicalThreadStartParamsSchema,
  threadStopParamsSchema as canonicalThreadStopParamsSchema,
  turnStartParamsSchema as canonicalTurnStartParamsSchema,
  turnSteerParamsSchema as canonicalTurnSteerParamsSchema,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { claudePermissionModeSchema } from "../interactive-contract.js";

const instructionModeSchema = z.enum(instructionModeValues);
const permissionEscalationSchema = z
  .enum(permissionEscalationValues)
  .nullable();
const permissionScopeSchema = z.enum(runtimePermissionScopeValues);
const writeRootsSchema = z.array(z.string()).optional();

const localPluginEntrySchema = z.object({
  path: z.string(),
  project: z.literal(true).optional(),
  type: z.literal("local"),
});

export const claudeThreadStartParamsSchema = z.object({
  additionalWorkspaceWriteRoots: writeRootsSchema,
  approvedPlanPermissionMode: claudePermissionModeSchema,
  baseInstructions: z.string(),
  chromeEnabled: z.boolean(),
  claudeAiConnectorsEnabled: z.boolean().optional(),
  commandGuardEnabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  cwd: z.string(),
  disallowedTools: z.array(z.string()).optional(),
  dynamicTools: z.array(dynamicToolSchema).optional(),
  instructionMode: instructionModeSchema,
  mcpAllow: z.array(z.string()).optional(),
  memoryEnabled: z.boolean().optional(),
  model: z.string().optional(),
  permissionEscalation: permissionEscalationSchema,
  permissionMode: claudePermissionModeSchema,
  permissionScope: permissionScopeSchema,
  plugins: z.array(localPluginEntrySchema).optional(),
  providerSubagentsEnabled: z.boolean().optional(),
  reasoningLevel: reasoningLevelSchema.optional(),
  stripAiCoAuthorsEnabled: z.boolean().optional(),
  threadId: z.string(),
  workflowsEnabled: z.boolean(),
});

export const claudeThreadResumeParamsSchema =
  claudeThreadStartParamsSchema.extend({
    baseInstructions: z.string().optional(),
    providerThreadId: z.string().nullable(),
  });

export const claudeThreadForkParamsSchema =
  claudeThreadStartParamsSchema.extend({
    baseInstructions: z.string().optional(),
    sourceProviderCheckpointId: z.string().min(1).optional(),
    sourceProviderThreadId: z.string(),
  });

export const claudeTurnStartParamsSchema = z.object({
  additionalWorkspaceWriteRoots: writeRootsSchema,
  chromeEnabled: z.boolean().optional(),
  claudeCodePermissionMode: z.literal("plan").optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  input: canonicalTurnStartParamsSchema.shape.input,
  mcpAllow: z.array(z.string()).optional(),
  memoryEnabled: z.boolean().optional(),
  model: z.string().optional(),
  permissionEscalation: permissionEscalationSchema,
  permissionMode: claudePermissionModeSchema.optional(),
  permissionScope: permissionScopeSchema.optional(),
  providerSubagentsEnabled: z.boolean().optional(),
  providerThreadId: z.string().nullable(),
  reasoningLevel: reasoningLevelSchema.optional(),
  threadId: z.string(),
  workflowsEnabled: z.boolean().optional(),
});

export const claudeTurnSteerParamsSchema = claudeTurnStartParamsSchema
  .omit({ config: true })
  .extend({
    expectedTurnId: z.string(),
    interrupt: z.boolean().optional(),
  });

const METHOD_SCHEMAS = {
  initialize: initializeParamsSchema,
  "model/list": modelListParamsSchema,
  "provider/health": providerMaintenanceParamsSchema,
  "provider/installation/run": providerInstallationRunParamsSchema,
  "provider/installation/status": providerMaintenanceParamsSchema,
  "provider/usage": providerMaintenanceParamsSchema,
  "skills/configure": skillsConfigureParamsSchema,
  "thread/discard": canonicalThreadDiscardParamsSchema,
  "thread/fork": canonicalThreadForkParamsSchema,
  "thread/resume": canonicalThreadResumeParamsSchema,
  "thread/start": canonicalThreadStartParamsSchema,
  "thread/stop": canonicalThreadStopParamsSchema,
  "turn/start": canonicalTurnStartParamsSchema,
  "turn/steer": canonicalTurnSteerParamsSchema,
} as const;

type MethodMap = typeof METHOD_SCHEMAS;
type KnownMethod = keyof MethodMap;

type CommandUnion = {
  [K in KnownMethod]: { method: K; params: z.infer<MethodMap[K]> };
}[KnownMethod];

export type ClaudeCodeJsonRpcRequest = CommandUnion & {
  jsonrpc: "2.0";
  id: string | number;
};

export type ThreadStartParams = z.infer<typeof claudeThreadStartParamsSchema>;
export type ThreadResumeParams = z.infer<typeof claudeThreadResumeParamsSchema>;
export type ThreadForkParams = z.infer<typeof claudeThreadForkParamsSchema>;
export type TurnStartParams = z.infer<typeof claudeTurnStartParamsSchema>;
export type TurnSteerParams = z.infer<typeof claudeTurnSteerParamsSchema>;
export type ThreadStopParams = z.infer<typeof canonicalThreadStopParamsSchema>;

type DecodeOutcome =
  | { kind: "not_a_request" }
  | { kind: "unknown_method"; id: string | number; method: string }
  | {
      kind: "invalid_params";
      id: string | number;
      method: string;
      issues: string;
    }
  | { kind: "request"; request: ClaudeCodeJsonRpcRequest };

function isKnownMethod(method: string): method is KnownMethod {
  return Object.hasOwn(METHOD_SCHEMAS, method);
}

function summarizeIssues(err: z.ZodError): string {
  return err.issues
    .map((issue) => {
      const loc = ["params", ...issue.path].join(".");
      return `${loc}: ${issue.message}`;
    })
    .join("; ");
}

export function decodeClaudeCodeJsonRpcRequest(raw: unknown): DecodeOutcome {
  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { kind: "not_a_request" };

  const { id, method, params } = envelope.data;
  if (!isKnownMethod(method)) {
    return { id, kind: "unknown_method", method };
  }

  const parsed = METHOD_SCHEMAS[method].safeParse(params ?? {});
  if (!parsed.success) {
    return {
      id,
      issues: summarizeIssues(parsed.error),
      kind: "invalid_params",
      method,
    };
  }

  return {
    kind: "request",
    request: {
      id,
      jsonrpc: "2.0",
      method,
      params: parsed.data,
    } as ClaudeCodeJsonRpcRequest,
  };
}
