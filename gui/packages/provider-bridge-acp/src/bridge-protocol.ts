import type {
  acpNativeReasoningSchema,
  acpPermissionCliSchema,
  acpPermissionEnvSchema,
  acpReasoningCliSchema,
} from "@cloudroom/domain";
import {
  initializeParamsSchema,
  modelListParamsSchema,
  providerInstallationRunParamsSchema,
  providerInstallationStatusParamsSchema,
  providerMaintenanceParamsSchema,
  skillsConfigureParamsSchema,
  threadDiscardParamsSchema,
  threadForkParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
} from "@cloudroom/provider-bridge-protocol";
import { z } from "zod";
import { acpSessionUpdateSchema, acpStopReasonSchema } from "./wire.js";

export const ACP_DEFAULT_MODEL_ID = "acp-default";
export const ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE = -32001;

export const ACP_TURN_STARTED_METHOD = "acp/turn/started";
export const ACP_TURN_COMPLETED_METHOD = "acp/turn/completed";
export const ACP_COMPACTION_STARTED_METHOD = "acp/compaction/started";
export const ACP_COMPACTION_COMPLETED_METHOD = "acp/compaction/completed";
export const ACP_UPDATE_METHOD = "acp/update";
export const ACP_FS_WRITE_METHOD = "acp/fs/write";
export const ACP_WARNING_METHOD = "acp/warning";

export type AcpBridgeReasoningCli = z.infer<typeof acpReasoningCliSchema>;
export type AcpBridgeNativeReasoning = z.infer<typeof acpNativeReasoningSchema>;
export type AcpBridgePermissionCli = z.infer<typeof acpPermissionCliSchema>;
export type AcpBridgePermissionEnv = z.infer<typeof acpPermissionEnvSchema>;

function rpcCommand<M extends string, P extends z.ZodTypeAny>(
  method: M,
  params: P,
) {
  return z.object({ method: z.literal(method), params });
}

const modelListWithOptionsSchema = modelListParamsSchema.extend({
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});

export const acpBridgeCommandSchema = z.discriminatedUnion("method", [
  rpcCommand("initialize", initializeParamsSchema),
  rpcCommand("model/list", modelListWithOptionsSchema),
  rpcCommand("provider/health", providerMaintenanceParamsSchema),
  rpcCommand("provider/usage", providerMaintenanceParamsSchema),
  rpcCommand(
    "provider/installation/status",
    providerInstallationStatusParamsSchema,
  ),
  rpcCommand("provider/installation/run", providerInstallationRunParamsSchema),
  rpcCommand("thread/start", threadStartParamsSchema),
  rpcCommand("thread/resume", threadResumeParamsSchema),
  rpcCommand("thread/fork", threadForkParamsSchema),
  rpcCommand("turn/start", turnStartParamsSchema),
  rpcCommand("turn/steer", turnSteerParamsSchema),
  rpcCommand("thread/stop", threadStopParamsSchema),
  rpcCommand("thread/discard", threadDiscardParamsSchema),
  rpcCommand("skills/configure", skillsConfigureParamsSchema),
]);

export type AcpBridgeCommand = z.infer<typeof acpBridgeCommandSchema>;

export const acpBridgeCommandMethodValues = acpBridgeCommandSchema.options.map(
  (variant) => variant.shape.method.value,
);

const threadIdField = z.string().min(1);

function threadEventParams<Shape extends z.ZodRawShape>(extra: Shape) {
  return z.object({ threadId: threadIdField, ...extra }).passthrough();
}

export const acpTurnStartedNotificationParamsSchema = threadEventParams({});

export const acpTurnCompletedNotificationParamsSchema = threadEventParams({
  stopReason: acpStopReasonSchema,
});

export const acpCompactionCompletedNotificationParamsSchema =
  z.discriminatedUnion("status", [
    threadEventParams({ status: z.literal("completed") }),
    threadEventParams({ status: z.literal("interrupted") }),
    threadEventParams({
      status: z.literal("skipped"),
      detail: z.string().min(1),
    }),
    threadEventParams({
      status: z.literal("failed"),
      error: z.string().min(1),
    }),
  ]);

export const acpUpdateNotificationParamsSchema = threadEventParams({
  update: acpSessionUpdateSchema,
});

export const acpFsWriteNotificationParamsSchema = threadEventParams({
  path: z.string().min(1),
  kind: z.enum(["add", "update"]),
  oldText: z.string().optional(),
  content: z.string(),
});

export const acpWarningNotificationParamsSchema = threadEventParams({
  summary: z.string().min(1),
  details: z.string().optional(),
});
