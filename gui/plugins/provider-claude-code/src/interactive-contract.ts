import type {
  PendingInteractionGrantablePermissionProfile,
  PendingInteractionGrantedPermissionProfile,
  RuntimePermissionPolicy,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  CLAUDE_USER_QUESTION_TOOL_NAME,
  claudeUserQuestionInputSchema,
  claudeUserQuestionOutputSchema,
  type ClaudeUserQuestion,
  type ClaudeUserQuestionInput,
  type ClaudeUserQuestionOutput,
  type ClaudeUserQuestionRequestParams,
} from "./user-question-schema.js";

export {
  CLAUDE_USER_QUESTION_TOOL_NAME,
  claudeUserQuestionInputSchema,
  type ClaudeUserQuestion,
  type ClaudeUserQuestionInput,
  type ClaudeUserQuestionOutput,
  type ClaudeUserQuestionRequestParams,
};

export const CLAUDE_EXIT_PLAN_MODE_TOOL_NAME = "ExitPlanMode";
export const CLAUDE_SANDBOX_NETWORK_TOOL_NAME = "SandboxNetworkAccess";

export const claudeExitPlanModeInputSchema = z.object({
  plan: z.string().min(1),
  planFilePath: z.string().min(1).optional(),
});

export function buildClaudePlanRejectionMessage(): string {
  return "The user rejected this plan. Do not call ExitPlanMode again with the same plan. Use AskUserQuestion to find out what they want changed, revise the plan, and only then propose it again.";
}

export const claudePermissionModeSchema = z.enum([
  "default",
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "plan",
]);
export type ClaudePermissionMode = z.infer<typeof claudePermissionModeSchema>;

const RUNTIME_TO_CLAUDE_MODE = new Map<
  RuntimePermissionPolicy["permissionMode"],
  ClaudePermissionMode
>([
  ["accept-edits", "acceptEdits"],
  ["auto", "auto"],
  ["full", "bypassPermissions"],
]);

export function toClaudePermissionMode(
  policy: RuntimePermissionPolicy,
): ClaudePermissionMode {
  return RUNTIME_TO_CLAUDE_MODE.get(policy.permissionMode) ?? "default";
}

const permissionRuleSchema = z.object({
  ruleContent: z.string().optional(),
  toolName: z.string(),
});

const permissionDestinationSchema = z.enum([
  "userSettings",
  "projectSettings",
  "localSettings",
  "session",
  "cliArg",
]);

function makePermissionUpdateUnion<Dest extends z.ZodTypeAny>(
  destination: Dest,
) {
  return z.discriminatedUnion("type", [
    z.object({
      behavior: z.literal("allow"),
      destination,
      rules: z.array(permissionRuleSchema).min(1),
      type: z.literal("addRules"),
    }),
    z.object({
      destination,
      directories: z.array(z.string()).min(1),
      type: z.literal("addDirectories"),
    }),
  ]);
}

const sessionPermissionUpdateSchema = makePermissionUpdateUnion(
  z.literal("session"),
);
type ClaudeSessionPermissionUpdate = z.infer<
  typeof sessionPermissionUpdateSchema
>;

export const claudeSuggestedPermissionUpdateSchema = makePermissionUpdateUnion(
  permissionDestinationSchema,
);
export type ClaudeSuggestedPermissionUpdate = z.infer<
  typeof claudeSuggestedPermissionUpdateSchema
>;

type ToolFileAccessClass = "read" | "write" | "read_write";

/** Tools that reach files. None gets a session rule for the whole tool. Monitor and PowerShell run shell commands, as Bash does. */
const FILE_TOOL_CLASS = new Map<string, ToolFileAccessClass>([
  ["Bash", "read_write"],
  ["Edit", "write"],
  ["Glob", "read"],
  ["Grep", "read"],
  ["LS", "read"],
  ["Monitor", "read_write"],
  ["NotebookEdit", "write"],
  ["PowerShell", "read_write"],
  ["Read", "read"],
  ["Write", "write"],
]);

export function isClaudeConcreteFileChangeToolName(toolName: string): boolean {
  return FILE_TOOL_CLASS.get(toolName) === "write";
}

function collectSuggestedDirectories(
  suggestions: readonly ClaudeSuggestedPermissionUpdate[] | undefined,
): string[] {
  if (!suggestions) return [];
  const unique = new Set<string>();
  for (const item of suggestions) {
    if (item.type === "addDirectories") {
      for (const dir of item.directories) unique.add(dir);
    }
  }
  return [...unique];
}

function offersToolWideRule(
  toolName: string,
  suggestions: readonly ClaudeSuggestedPermissionUpdate[] | undefined,
): boolean {
  if (!suggestions) return false;
  return suggestions.some(
    (item) =>
      item.type === "addRules" &&
      item.rules.every(
        (rule) => rule.toolName === toolName && rule.ruleContent === undefined,
      ),
  );
}

export function toPendingInteractionPermissionProfile(args: {
  suggestions: ClaudeSuggestedPermissionUpdate[] | undefined;
  toolName: string;
}): PendingInteractionGrantablePermissionProfile {
  // Only Claude's explicit directory suggestions become filesystem grants,
  // and addDirectories unlocks both reads and writes (#3082).
  const dirs = collectSuggestedDirectories(args.suggestions);
  const fileSystem = dirs.length > 0 ? { read: dirs, write: dirs } : null;

  // Tool-wide rules qualify only for non-file tools; scoped rules stay
  // Allow-once (#3014, #3082). SandboxNetworkAccess uses per-host grants.
  const isFileTool = FILE_TOOL_CLASS.has(args.toolName);
  const canGrantNetworkOrWholeTool =
    args.toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME ||
    (!isFileTool && offersToolWideRule(args.toolName, args.suggestions));

  return {
    fileSystem,
    network: canGrantNetworkOrWholeTool ? { enabled: true } : null,
  };
}

export interface ClaudePermissionRequestApprovalParams {
  threadId: string;
  providerThreadId: string;
  turnId: string | null;
  itemId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason: string | null;
  permissions: PendingInteractionGrantablePermissionProfile;
}

const decisionClassSchema = z.enum([
  "user_temporary",
  "user_permanent",
  "user_reject",
]);

const permissionResponseSchema = z.discriminatedUnion("behavior", [
  z.object({
    behavior: z.literal("allow"),
    decisionClassification: decisionClassSchema.optional(),
    kind: z.literal("permission_request"),
    updatedPermissions: z.array(sessionPermissionUpdateSchema).optional(),
  }),
  z.object({
    behavior: z.literal("deny"),
    decisionClassification: decisionClassSchema.optional(),
    interrupt: z.boolean().optional(),
    kind: z.literal("permission_request"),
    message: z.string(),
  }),
]);

const userQuestionResponseSchema = z.object({
  behavior: z.literal("allow"),
  kind: z.literal("user_question"),
  updatedInput: claudeUserQuestionOutputSchema,
});

const interactiveResponseSchema = z.union([
  permissionResponseSchema,
  userQuestionResponseSchema,
]);
export type ClaudeInteractiveResponse = z.infer<
  typeof interactiveResponseSchema
>;

export function buildClaudeSessionPermissionUpdates(args: {
  permissions: PendingInteractionGrantedPermissionProfile;
  toolName: string | null | undefined;
}): ClaudeSessionPermissionUpdate[] | undefined {
  const result: ClaudeSessionPermissionUpdate[] = [];
  const mergedDirs = [
    ...new Set([
      ...(args.permissions.fileSystem?.read ?? []),
      ...(args.permissions.fileSystem?.write ?? []),
    ]),
  ];
  if (mergedDirs.length > 0) {
    result.push({
      destination: "session",
      directories: mergedDirs,
      type: "addDirectories",
    });
  }

  // Claude tracks sandbox hosts internally; avoid turning a host approval into
  // a whole-tool SandboxNetworkAccess rule (#3082).
  if (
    args.toolName &&
    args.toolName !== CLAUDE_SANDBOX_NETWORK_TOOL_NAME &&
    args.permissions.network?.enabled === true
  ) {
    result.push({
      behavior: "allow",
      destination: "session",
      rules: [{ toolName: args.toolName }],
      type: "addRules",
    });
  }

  return result.length > 0 ? result : undefined;
}
