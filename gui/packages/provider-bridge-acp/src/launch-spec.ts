import {
  acpNativeReasoningSchema,
  acpPermissionCliSchema,
  acpPermissionEnvSchema,
  acpReasoningCliSchema,
  normalizeProviderNativeRoots,
  providerNativeRootInputSchema,
  providerNativeRootsSchema,
} from "@cloudroom/domain";
import { z } from "zod";

const nonEmptyString = z.string().min(1);

const modelCliSpecSchema = z
  .object({
    listArgs: z.array(z.string()),
    selectFlag: nonEmptyString.optional(),
    primaryModels: z.array(z.string()),
  })
  .strict()
  .transform((cli) => (cli.listArgs.length === 0 ? undefined : cli));

const nativeSkillRootsSpecSchema = z
  .object({
    user: z.array(providerNativeRootInputSchema).default([]),
    project: z.array(providerNativeRootInputSchema).default([]),
  })
  .strict()
  .superRefine((rawRoots, refinement) => {
    const check = providerNativeRootsSchema.safeParse(
      normalizeProviderNativeRoots(rawRoots),
    );
    if (check.success) {
      return;
    }
    for (const problem of check.error.issues) {
      refinement.addIssue({
        code: "custom",
        path: problem.path,
        message: problem.message,
      });
    }
  });

export const acpLaunchSpecSchema = z
  .object({
    displayName: nonEmptyString,
    command: nonEmptyString,
    args: z.array(z.string()),
    env: z.record(nonEmptyString, z.string()),
    cwd: nonEmptyString.optional(),
    modelCli: modelCliSpecSchema.optional(),
    reasoningCli: acpReasoningCliSchema.optional(),
    nativeReasoning: acpNativeReasoningSchema.optional(),
    nativeSkillRoots: nativeSkillRootsSpecSchema.optional(),
    permissionCli: acpPermissionCliSchema.optional(),
    permissionEnv: acpPermissionEnvSchema.optional(),
  })
  .strict();

export type AcpLaunchSpec = z.infer<typeof acpLaunchSpecSchema>;

function hasConfiguredMode(
  modes:
    | { full?: unknown; workspaceWrite?: unknown; readonly?: unknown }
    | undefined,
): boolean {
  if (!modes) {
    return false;
  }
  return (
    modes.full !== undefined ||
    modes.workspaceWrite !== undefined ||
    modes.readonly !== undefined
  );
}

export function normalizeAcpLaunchSpec(spec: AcpLaunchSpec): AcpLaunchSpec {
  const result: AcpLaunchSpec = {
    displayName: spec.displayName,
    command: spec.command,
    args: spec.args,
    env: spec.env,
  };
  if (spec.cwd !== undefined) {
    result.cwd = spec.cwd;
  }
  if (spec.modelCli && spec.modelCli.listArgs.length > 0) {
    result.modelCli = spec.modelCli;
  }
  if (spec.reasoningCli !== undefined) {
    result.reasoningCli = spec.reasoningCli;
  }
  if (spec.nativeReasoning !== undefined) {
    result.nativeReasoning = spec.nativeReasoning;
  }
  if (spec.nativeSkillRoots !== undefined) {
    result.nativeSkillRoots = spec.nativeSkillRoots;
  }
  if (spec.permissionCli && hasConfiguredMode(spec.permissionCli)) {
    result.permissionCli = spec.permissionCli;
  }
  if (spec.permissionEnv && hasConfiguredMode(spec.permissionEnv)) {
    result.permissionEnv = spec.permissionEnv;
  }
  return result;
}
