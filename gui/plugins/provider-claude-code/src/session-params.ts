import {
  buildShellEnvOverrides,
  jsonValueSchema,
  removeCommandMentionsFromPromptInput,
  type DynamicTool,
  type InstructionMode,
  type PromptInput,
  type ReasoningLevel,
  type RuntimePermissionPolicy,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  toClaudePermissionMode,
  type ClaudePermissionMode,
} from "./interactive-contract.js";

export interface ClaudeCodeSkillRoot {
  id: string;
  localPluginPath: string;
}

export type ClaudeSessionExecutionOptions = RuntimePermissionPolicy & {
  model?: string | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  instructions?: string | undefined;
  envVars?: Record<string, string> | undefined;
  claudeCodePermissionMode?: "plan" | undefined;
  workflowsEnabled: boolean;
  commandGuardEnabled?: boolean;
  stripAiCoAuthorsEnabled?: boolean | undefined;
  chromeEnabled: boolean;
  claudeAiConnectorsEnabled?: boolean | undefined;
  memoryEnabled?: boolean | undefined;
  providerSubagentsEnabled?: boolean | undefined;
  skillRoots?: readonly ClaudeCodeSkillRoot[] | undefined;
};

type CanonicalExecutionInput = RuntimePermissionPolicy & {
  envVars?: Record<string, string> | undefined;
  instructions?: string | undefined;
  model?: string | undefined;
  providerOptions?: Record<string, unknown> | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
};

interface SessionParamsInput {
  cwd: string;
  disallowedTools?: readonly string[] | undefined;
  dynamicTools?: readonly DynamicTool[] | undefined;
  instructionMode: InstructionMode;
  options: CanonicalExecutionInput;
  skillRoots?: readonly ClaudeCodeSkillRoot[] | undefined;
  threadId: string;
}

interface TurnParamsInput {
  expectedTurnId?: string | undefined;
  input: readonly PromptInput[];
  interrupt?: boolean | undefined;
  options: CanonicalExecutionInput;
  providerThreadId: string | null;
  threadId: string;
}

const claudeOptionsSchema = z
  .object({
    additionalWorkspaceWriteRoots: z.array(z.string()).optional(),
    chromeEnabled: z.boolean().optional(),
    claudeAiConnectorsEnabled: z.boolean().optional(),
    claudeCodePermissionMode: z.literal("plan").optional(),
    commandGuardEnabled: z.boolean().optional(),
    mcpAllow: z.array(z.string()).optional(),
    memoryEnabled: z.boolean().optional(),
    providerSubagentsEnabled: z.boolean().optional(),
    stripAiCoAuthorsEnabled: z.boolean().optional(),
    workflowsEnabled: z.boolean().optional(),
  })
  .passthrough();

function encodeEnvConfig(
  envVars: Record<string, string> | undefined,
): Record<string, unknown> | undefined {
  return envVars ? { envVars: buildShellEnvOverrides(envVars) } : undefined;
}

function encodeWorkspaceWriteRoots(
  policy: RuntimePermissionPolicy,
  roots: readonly string[] | undefined,
): { additionalWorkspaceWriteRoots: string[] } | undefined {
  if (policy.permissionScope !== "workspace" || !roots || roots.length === 0) {
    return undefined;
  }
  return { additionalWorkspaceWriteRoots: [...roots] };
}

function encodeSkillPlugins(
  skillRoots: readonly ClaudeCodeSkillRoot[] | undefined,
) {
  if (!skillRoots || skillRoots.length === 0) return undefined;
  return {
    plugins: skillRoots.map((root) => ({
      path: root.localPluginPath,
      type: "local" as const,
      // Project-local skills load only alongside folder settings (#4258).
      ...(root.id.startsWith("project-skills:")
        ? { project: true as const }
        : {}),
    })),
  };
}

function encodeDynamicTools(tools: readonly DynamicTool[] | undefined) {
  if (!tools || tools.length === 0) return undefined;
  return {
    dynamicTools: tools.map((tool) => ({
      description: tool.description,
      inputSchema: jsonValueSchema.parse(tool.inputSchema),
      name: tool.name,
    })),
  };
}

export function buildClaudeSessionParams(
  args: SessionParamsInput,
): Record<string, unknown> {
  const opts = claudeOptionsSchema.parse(args.options.providerOptions ?? {});
  const approvedMode: ClaudePermissionMode = toClaudePermissionMode(
    args.options,
  );
  const effectiveMode: ClaudePermissionMode =
    opts.claudeCodePermissionMode ?? approvedMode;
  const config = encodeEnvConfig(args.options.envVars);
  const extraWriteRoots = encodeWorkspaceWriteRoots(
    args.options,
    opts.additionalWorkspaceWriteRoots,
  );
  const plugins = encodeSkillPlugins(args.skillRoots);
  const dynamicTools = encodeDynamicTools(args.dynamicTools);

  return {
    approvedPlanPermissionMode: approvedMode,
    baseInstructions: args.options.instructions ?? "",
    chromeEnabled: opts.chromeEnabled ?? false,
    claudeAiConnectorsEnabled: opts.claudeAiConnectorsEnabled,
    cwd: args.cwd,
    instructionMode: args.instructionMode,
    mcpAllow: opts.mcpAllow,
    memoryEnabled: opts.memoryEnabled,
    permissionEscalation: args.options.permissionEscalation,
    permissionMode: effectiveMode,
    permissionScope: args.options.permissionScope,
    providerSubagentsEnabled: opts.providerSubagentsEnabled,
    threadId: args.threadId,
    workflowsEnabled: opts.workflowsEnabled ?? false,
    ...(opts.commandGuardEnabled === false
      ? { commandGuardEnabled: false }
      : {}),
    ...(opts.stripAiCoAuthorsEnabled === false
      ? { stripAiCoAuthorsEnabled: false }
      : {}),
    ...(extraWriteRoots ?? {}),
    ...(plugins ?? {}),
    ...(config ? { config } : {}),
    ...(args.options.model ? { model: args.options.model } : {}),
    ...(args.options.reasoningLevel
      ? { reasoningLevel: args.options.reasoningLevel }
      : {}),
    ...(dynamicTools ?? {}),
    ...(args.disallowedTools && args.disallowedTools.length > 0
      ? { disallowedTools: [...args.disallowedTools] }
      : {}),
  };
}

export function buildClaudeTurnParams(
  args: TurnParamsInput,
): Record<string, unknown> {
  const opts = claudeOptionsSchema.parse(args.options.providerOptions ?? {});
  const config = encodeEnvConfig(args.options.envVars);
  const extraWriteRoots = encodeWorkspaceWriteRoots(
    args.options,
    opts.additionalWorkspaceWriteRoots,
  );
  const normalizedInput =
    opts.claudeCodePermissionMode === "plan"
      ? removeCommandMentionsFromPromptInput(args.input, {
          name: "plan",
          trigger: "/",
        })
      : [...args.input];

  return {
    chromeEnabled: opts.chromeEnabled,
    input: normalizedInput,
    mcpAllow: opts.mcpAllow,
    memoryEnabled: opts.memoryEnabled,
    permissionEscalation: args.options.permissionEscalation,
    permissionMode: toClaudePermissionMode(args.options),
    permissionScope: args.options.permissionScope,
    providerSubagentsEnabled: opts.providerSubagentsEnabled,
    providerThreadId: args.providerThreadId,
    threadId: args.threadId,
    workflowsEnabled: opts.workflowsEnabled,
    ...(args.expectedTurnId !== undefined
      ? { expectedTurnId: args.expectedTurnId }
      : {}),
    ...(args.interrupt ? { interrupt: true } : {}),
    ...(args.options.model ? { model: args.options.model } : {}),
    ...(args.options.reasoningLevel
      ? { reasoningLevel: args.options.reasoningLevel }
      : {}),
    ...(config ? { config } : {}),
    ...(extraWriteRoots ?? {}),
    ...(opts.claudeCodePermissionMode !== undefined
      ? { claudeCodePermissionMode: opts.claudeCodePermissionMode }
      : {}),
  };
}
