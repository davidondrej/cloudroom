import {
  promptModeSchema,
  reasoningLevelSchema,
  runtimePermissionPolicySchema,
  serviceTierSchema,
} from "@cloudroom/domain";
import { z } from "zod";

const executionSettingsSchema = z.object({
  model: z.string().min(1).optional(),
  serviceTier: serviceTierSchema.optional(),
  reasoningLevel: reasoningLevelSchema.optional(),
  promptMode: promptModeSchema.optional(),
  instructions: z.string().optional(),
  envVars: z.record(z.string(), z.string()).optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});

export const bridgeExecutionOptionsSchema = executionSettingsSchema.and(
  runtimePermissionPolicySchema,
);

export type BridgeExecutionOptions = z.infer<
  typeof bridgeExecutionOptionsSchema
>;
