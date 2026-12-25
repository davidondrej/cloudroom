import {
  BRANCH_LIST_QUERY_MAX_LENGTH,
  canonicalizeHostPath,
  changedMessageLenientSchema,
  changedMessageSchema,
  contextSnapshotSchema,
  gitBranchNameSchema,
  gitBranchSelectionSchema,
  isWindowsHostPath,
  jsonValueSchema,
} from "@cloudroom/domain";
import { flag, nonEmpty, num, text } from "@cloudroom/domain/shapes";
import { z } from "zod";

export {
  BRANCH_LIST_LIMIT_MAX,
  FILE_LIST_LIMIT_MAX,
  FILE_LIST_QUERY_MAX_LENGTH,
  gitBranchNameSchema,
} from "@cloudroom/domain";

export const THREAD_EVENT_LIST_PAGE_SIZE = 100;

export const threadContextWindowUsageSchema = z.object({
  snapshot: contextSnapshotSchema.optional(),
  usedTokens: num,
  modelContextWindow: num,
  estimated: flag,
  history: z.array(num).optional(),
  compactions: num.optional(),
});
export type ThreadContextWindowUsage = z.infer<
  typeof threadContextWindowUsageSchema
>;
export type ThreadContextResponse = { usage: ThreadContextWindowUsage | null };

export const unmanagedBranchSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("existing"), name: gitBranchNameSchema }),
  z.strictObject({ kind: z.literal("new"), baseBranch: gitBranchNameSchema }),
]);
export type UnmanagedBranchSpec = z.infer<typeof unmanagedBranchSpecSchema>;

export const workspaceArgsSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("unmanaged"),
    path: nonEmpty
      .transform((path) =>
        isWindowsHostPath(path) ? canonicalizeHostPath(path) : path,
      )
      .nullable(),
    branch: unmanagedBranchSpecSchema.optional(),
  }),
  z.object({
    type: z.literal("managed-worktree"),
    baseBranch: gitBranchSelectionSchema,
  }),
  z.object({ type: z.literal("personal") }),
]);
export type WorkspaceArgs = z.infer<typeof workspaceArgsSchema>;

export const reuseEnvironmentSchema = z.object({
  type: z.literal("reuse"),
  environmentId: nonEmpty,
});

export const hostEnvironmentSchema = z
  .object({
    type: z.literal("host"),
    hostId: nonEmpty.optional(),
    workspace: workspaceArgsSchema,
  })
  .refine(
    ({ hostId, workspace }) =>
      hostId !== undefined || workspace.type === "personal",
    {
      path: ["hostId"],
      message: "hostId is required unless workspace.type is personal",
    },
  );

export type EnvironmentArgs =
  | z.infer<typeof reuseEnvironmentSchema>
  | z.infer<typeof hostEnvironmentSchema>;

export const projectDefaultEnvironmentSchema = z.object({
  type: z.literal("project-default"),
});

const providerInputs = jsonValueSchema.nullable().default(null);

const providerEnvironmentSchema = z.object({
  type: z.literal("provider"),
  environmentProviderId: nonEmpty,
  machine: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("existing"), hostId: nonEmpty }),
      z.object({
        type: z.literal("new"),
        machineProviderId: nonEmpty,
        inputs: providerInputs,
      }),
    ])
    .optional(),
  inputs: providerInputs,
});
export type ProviderEnvironmentArgs = z.infer<typeof providerEnvironmentSchema>;

export const environmentProviderInstanceKeySchema = nonEmpty.max(128);

export const providerReadyEnvironmentSchema = z.discriminatedUnion("type", [
  reuseEnvironmentSchema,
  z.object({
    type: z.literal("host"),
    hostId: nonEmpty,
    path: nonEmpty,
    mergeBaseBranch: gitBranchNameSchema.optional(),
    ownsPath: flag.default(true),
  }),
]);
export type ProviderReadyEnvironmentInput = z.input<
  typeof providerReadyEnvironmentSchema
>;

export const createThreadEnvironmentArgsSchema = z.discriminatedUnion("type", [
  reuseEnvironmentSchema,
  hostEnvironmentSchema,
  projectDefaultEnvironmentSchema,
  providerEnvironmentSchema,
]);
export type CreateThreadEnvironmentArgs = z.infer<
  typeof createThreadEnvironmentArgsSchema
>;

export const pathListIncludeQueryValueSchema = z.enum(["true", "false"]);
export type PathListIncludeQueryValue = z.infer<
  typeof pathListIncludeQueryValueSchema
>;

export const branchListQuerySchema = z.object({
  query: nonEmpty.max(BRANCH_LIST_QUERY_MAX_LENGTH).optional(),
  limit: text.regex(/^\d+$/).optional(),
});

export const serverMessageSchema = changedMessageSchema;
export const serverMessageLenientSchema = changedMessageLenientSchema;

export const pluginSignalLenientSchema = z.object({
  type: z.literal("plugin-signal"),
  pluginId: nonEmpty,
  channel: nonEmpty,
  payload: z.unknown(),
});
export const pluginSignalSchema = pluginSignalLenientSchema.strict();
export type PluginSignal = z.infer<typeof pluginSignalSchema>;

export type WorkspaceFile = { path: string; name: string };
export type WorkspaceFileListResponse = {
  files: WorkspaceFile[];
  truncated: boolean;
};
export type WorkspacePathEntry = WorkspaceFile & {
  kind: "file" | "directory";
  score: number;
  positions: number[];
};
export type WorkspacePathListResponse = {
  paths: WorkspacePathEntry[];
  truncated: boolean;
};

export function isCommaSeparatedIncludeQueryValue(args: {
  allowedValues: readonly string[];
  value: string;
}): boolean {
  return args.value
    .split(",")
    .every((part) => part !== "" && args.allowedValues.includes(part));
}

export function rejectMultipleWorkspaceSelectors(
  query: Partial<Record<"environmentId" | "hostId", string>>,
  context: z.RefinementCtx,
): void {
  const { environmentId, hostId } = query;
  if (environmentId === undefined || hostId === undefined) return;
  const message = "hostId and environmentId are mutually exclusive";
  context.addIssue({ code: "custom", message });
}
