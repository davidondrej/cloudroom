import type {
  DynamicTool,
  PermissionMode,
  ReasoningLevel,
  ServiceTier,
} from "@cloudroom/domain";
import path from "node:path";
import {
  ACP_DEFAULT_MODEL_ID,
  type AcpBridgeNativeReasoning,
  type AcpBridgePermissionCli,
  type AcpBridgePermissionEnv,
  type AcpBridgeReasoningCli,
} from "./bridge-protocol.js";
import { cursorParameterizedSelection } from "./cursor-model-selection.js";
import type { AcpLaunchSpec } from "./launch-spec.js";

export interface AcpSkillRoot {
  id: string;
  skillDirectoryRootPath: string;
  skills: readonly { name: string; description: string }[];
}

export interface AcpSessionExecutionOptions {
  model?: string | undefined;
  serviceTier?: ServiceTier | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  instructions?: string | undefined;
  envVars?: Record<string, string> | undefined;
  permissionMode: PermissionMode;
  skillRoots?: readonly AcpSkillRoot[] | undefined;
}

export interface AcpAgentCommandParam {
  command: string;
  args: string[];
  cwd?: string;
  envVars?: Record<string, string>;
}

export interface AcpModelListParams {
  listCommand?: AcpAgentCommandParam;
  agent?: AcpAgentCommandParam;
  primaryModels: string[];
  reasoningProbePriorityModelIds: string[];
  parameterizedModelPicker: boolean;
  reasoningCli?: AcpBridgeReasoningCli;
  nativeReasoning?: AcpBridgeNativeReasoning;
}

type AcpModelSelection =
  | {
      listCommand: AcpAgentCommandParam;
      selectFlag: string;
      model: string;
      reasoningLevel?: ReasoningLevel;
      serviceTier?: ServiceTier;
    }
  | {
      modelId: string;
      reasoningLevel?: ReasoningLevel;
      serviceTier?: ServiceTier;
    };

export interface AcpSessionParams {
  threadId: string;
  cwd: string;
  agent: { command: string; args: string[] };
  dialectId?: string | undefined;
  providerId?: string | undefined;
  modelSelection?: AcpModelSelection;
  launchReasoningLevel?: ReasoningLevel;
  reasoningCli?: AcpBridgeReasoningCli;
  nativeReasoning?: AcpBridgeNativeReasoning;
  parameterizedModelPicker: boolean;
  permissionCli?: AcpBridgePermissionCli;
  permissionEnv?: AcpBridgePermissionEnv;
  permissionMode: "accept-edits" | "full";
  workspaceWriteRoots: string[];
  envVars?: Record<string, string>;
  instructions?: string;
  dynamicTools?: readonly DynamicTool[];
}

const SKILLS_HEADER =
  "Cloudroom skills are reusable instruction folders. When the current task matches a listed skill description, read that skill's SKILL.md at the absolute path before proceeding; you may read supporting files in the same skill directory that SKILL.md references. If a listed path does not exist, the list is stale and should be ignored.";

function cleanSkillDescription(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/[<>]/gu, "")
    .trim();
  return cleaned.length > 0 ? cleaned : "(description unavailable)";
}

function formatSkillsBlock(
  roots: readonly AcpSkillRoot[] | undefined,
): string | undefined {
  if (!roots || roots.length === 0) {
    return undefined;
  }
  const bullets: string[] = [];
  for (const root of roots) {
    for (const skill of root.skills) {
      const skillDoc = path.join(
        root.skillDirectoryRootPath,
        skill.name,
        "SKILL.md",
      );
      bullets.push(
        `- ${skill.name}: ${cleanSkillDescription(skill.description)} (SKILL.md: ${skillDoc})`,
      );
    }
  }
  if (bullets.length === 0) {
    return undefined;
  }
  return [SKILLS_HEADER, "", "Available Cloudroom skills:", ...bullets].join(
    "\n",
  );
}

function combineInstructions(
  options: AcpSessionExecutionOptions,
): string | undefined {
  const sections: string[] = [];
  const base = options.instructions?.trim();
  if (base) {
    sections.push(base);
  }
  const skills = formatSkillsBlock(options.skillRoots);
  if (skills) {
    sections.push(skills);
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}

function toCommandParam(
  spec: AcpLaunchSpec,
  args: readonly string[],
): AcpAgentCommandParam {
  const param: AcpAgentCommandParam = {
    command: spec.command,
    args: [...args],
  };
  if (spec.cwd !== undefined) {
    param.cwd = spec.cwd;
  }
  if (Object.keys(spec.env).length > 0) {
    param.envVars = spec.env;
  }
  return param;
}

function modelListCommandFor(
  spec: AcpLaunchSpec,
): AcpAgentCommandParam | undefined {
  if (!spec.modelCli || spec.modelCli.listArgs.length === 0) {
    return undefined;
  }
  return toCommandParam(spec, spec.modelCli.listArgs);
}

interface BuildModelListOptions {
  parameterizedModelPicker: boolean;
  primaryModels?: readonly string[];
  reasoningProbePriorityModelIds: readonly string[];
}

export function buildAcpModelListParams(
  launchSpec: AcpLaunchSpec | null,
  options: BuildModelListOptions,
): AcpModelListParams {
  const base: AcpModelListParams = {
    primaryModels: [
      ...(options.primaryModels ?? launchSpec?.modelCli?.primaryModels ?? []),
    ],
    reasoningProbePriorityModelIds: [...options.reasoningProbePriorityModelIds],
    parameterizedModelPicker: options.parameterizedModelPicker,
  };
  if (!launchSpec) {
    return base;
  }
  const listCommand = modelListCommandFor(launchSpec);
  if (listCommand) {
    base.listCommand = listCommand;
  } else {
    base.agent = toCommandParam(launchSpec, launchSpec.args);
  }
  if (launchSpec.reasoningCli !== undefined) {
    base.reasoningCli = launchSpec.reasoningCli;
  }
  if (launchSpec.nativeReasoning !== undefined) {
    base.nativeReasoning = launchSpec.nativeReasoning;
  }
  return base;
}

type ModelSelectionInput = Pick<
  AcpSessionExecutionOptions,
  "model" | "reasoningLevel" | "serviceTier"
>;

function resolveModelSelection(
  spec: AcpLaunchSpec,
  input: ModelSelectionInput,
  parameterizedPicker: boolean,
  dialectId: string | undefined,
): AcpModelSelection | undefined {
  const model = input.model;
  if (!model || model === ACP_DEFAULT_MODEL_ID) {
    return undefined;
  }
  const listCommand = modelListCommandFor(spec);
  const selectFlag = spec.modelCli?.selectFlag;
  if (parameterizedPicker || !listCommand || !selectFlag) {
    const selected =
      parameterizedPicker && dialectId === "cursor"
        ? cursorParameterizedSelection(model, input.reasoningLevel)
        : {
            modelId: model,
            ...(input.reasoningLevel !== undefined
              ? { reasoningLevel: input.reasoningLevel }
              : {}),
          };
    return parameterizedPicker && input.serviceTier !== undefined
      ? { ...selected, serviceTier: input.serviceTier }
      : selected;
  }
  const cliSelection: AcpModelSelection = {
    listCommand,
    selectFlag,
    model,
  };
  if (input.reasoningLevel !== undefined) {
    cliSelection.reasoningLevel = input.reasoningLevel;
  }
  if (input.serviceTier === "fast") {
    cliSelection.serviceTier = input.serviceTier;
  }
  return cliSelection;
}

function validatePermissionMode(
  mode: PermissionMode,
  providerLabel: string,
): "accept-edits" | "full" {
  if (mode === "auto") {
    throw new Error(
      `Provider "${providerLabel}" does not support permission mode "auto".`,
    );
  }
  return mode;
}

export function applyAcpTurnSettings(
  construction: AcpSessionParams,
  launchSpec: AcpLaunchSpec | null,
  options: ModelSelectionInput &
    Pick<AcpSessionExecutionOptions, "envVars"> &
    Partial<Pick<AcpSessionExecutionOptions, "permissionMode">>,
): AcpSessionParams {
  let updated = construction;
  if (launchSpec !== null && options.model !== undefined) {
    const {
      modelSelection: _prevModel,
      launchReasoningLevel: _prevReasoning,
      ...base
    } = construction;
    const modelSelection = resolveModelSelection(
      launchSpec,
      options,
      construction.parameterizedModelPicker,
      construction.dialectId,
    );
    updated = {
      ...base,
      ...(modelSelection !== undefined ? { modelSelection } : {}),
      ...(launchSpec.reasoningCli !== undefined &&
      options.reasoningLevel !== undefined
        ? { launchReasoningLevel: options.reasoningLevel }
        : {}),
    };
  }
  if (options.envVars && Object.keys(options.envVars).length > 0) {
    updated = {
      ...updated,
      envVars: { ...launchSpec?.env, ...options.envVars },
    };
  }
  if (
    options.permissionMode !== undefined &&
    options.permissionMode !== construction.permissionMode
  ) {
    updated = {
      ...updated,
      permissionMode: validatePermissionMode(
        options.permissionMode,
        launchSpec?.displayName ?? construction.agent.command,
      ),
    };
  }
  return updated;
}

interface BuildSessionParamsInput {
  additionalWorkspaceWriteRoots: readonly string[];
  cwd: string;
  dialectId?: string | undefined;
  providerId?: string | undefined;
  dynamicTools?: readonly DynamicTool[] | undefined;
  launchSpec: AcpLaunchSpec;
  options: AcpSessionExecutionOptions;
  providerLabel: string;
  threadId: string;
  parameterizedModelPicker: boolean;
}

export function buildAcpSessionParams(
  args: BuildSessionParamsInput,
): AcpSessionParams {
  const { launchSpec, options } = args;
  const cwd = launchSpec.cwd ?? args.cwd;
  const mergedEnv = { ...launchSpec.env, ...options.envVars };
  const permissionMode = validatePermissionMode(
    options.permissionMode,
    args.providerLabel,
  );
  const modelSelection = resolveModelSelection(
    launchSpec,
    options,
    args.parameterizedModelPicker,
    args.dialectId,
  );
  const instructions = combineInstructions(options);

  const params: AcpSessionParams = {
    threadId: args.threadId,
    cwd,
    agent: {
      command: launchSpec.command,
      args: [...launchSpec.args],
    },
    parameterizedModelPicker: args.parameterizedModelPicker,
    permissionMode,
    workspaceWriteRoots: [cwd, ...args.additionalWorkspaceWriteRoots],
  };

  if (args.dialectId !== undefined) {
    params.dialectId = args.dialectId;
  }
  if (args.providerId !== undefined) {
    params.providerId = args.providerId;
  }
  if (modelSelection !== undefined) {
    params.modelSelection = modelSelection;
  }
  if (
    launchSpec.reasoningCli !== undefined &&
    options.reasoningLevel !== undefined
  ) {
    params.launchReasoningLevel = options.reasoningLevel;
  }
  if (launchSpec.reasoningCli !== undefined) {
    params.reasoningCli = launchSpec.reasoningCli;
  }
  if (launchSpec.nativeReasoning !== undefined) {
    params.nativeReasoning = launchSpec.nativeReasoning;
  }
  if (launchSpec.permissionCli !== undefined) {
    params.permissionCli = launchSpec.permissionCli;
  }
  if (launchSpec.permissionEnv !== undefined) {
    params.permissionEnv = launchSpec.permissionEnv;
  }
  if (Object.keys(mergedEnv).length > 0) {
    params.envVars = mergedEnv;
  }
  if (instructions !== undefined) {
    params.instructions = instructions;
  }
  if (args.dynamicTools && args.dynamicTools.length > 0) {
    params.dynamicTools = args.dynamicTools;
  }
  return params;
}
