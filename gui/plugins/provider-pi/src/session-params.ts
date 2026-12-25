import {
  buildShellEnvOverrides,
  type DynamicTool,
  type InstructionMode,
  type ReasoningLevel,
} from "@cloudroom/plugin-sdk/provider-bridge";

type PiThinkingEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max";

const REASONING_TO_PI_THINKING: Readonly<
  Record<ReasoningLevel, PiThinkingEffort | undefined>
> = {
  none: "off",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  ultracode: undefined,
  ultra: undefined,
  persistent: undefined,
};

function mapReasoningToPiThinking(
  level: ReasoningLevel | undefined,
): PiThinkingEffort | undefined {
  return level === undefined ? undefined : REASONING_TO_PI_THINKING[level];
}

interface SessionOptionInput {
  model?: string | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  instructions?: string | undefined;
  envVars?: Record<string, string> | undefined;
  providerOptions?: Record<string, unknown>;
}

interface SessionParamBuildInput {
  threadId: string;
  cwd: string;
  options: SessionOptionInput;
  instructionMode: InstructionMode;
  dynamicTools?: readonly DynamicTool[] | undefined;
  additionalSkillPaths?: readonly string[] | undefined;
}

export interface PiSessionParams {
  commandGuardEnabled?: boolean;
  additionalSkillPaths?: readonly string[];
  appendSystemPrompt?: string;
  baseInstructions?: string;
  cwd: string;
  dynamicTools?: readonly DynamicTool[];
  model?: string;
  shellEnvOverrides: Record<string, string>;
  thinkingLevel?: PiThinkingEffort;
}

export interface PiTurnOptions {
  model: string | undefined;
  thinkingLevel: PiThinkingEffort | undefined;
}

export function buildPiTurnOptions(options: SessionOptionInput): PiTurnOptions {
  return {
    model: options.model || undefined,
    thinkingLevel: mapReasoningToPiThinking(options.reasoningLevel),
  };
}

export function buildPiSessionParams(
  input: SessionParamBuildInput,
): PiSessionParams {
  const result: PiSessionParams = {
    cwd: input.cwd,
    shellEnvOverrides: {
      ROOM_THREAD_ID: input.threadId,
      ...buildShellEnvOverrides(input.options.envVars),
    },
  };

  if (input.options.providerOptions?.["commandGuardEnabled"] === false) {
    result.commandGuardEnabled = false;
  }

  const trimmedInstructions = input.options.instructions?.trim();
  if (trimmedInstructions) {
    if (input.instructionMode === "replace") {
      result.baseInstructions = trimmedInstructions;
    } else {
      result.appendSystemPrompt = trimmedInstructions;
    }
  }

  const { model, thinkingLevel } = buildPiTurnOptions(input.options);
  if (model !== undefined) {
    result.model = model;
  }
  if (thinkingLevel !== undefined) {
    result.thinkingLevel = thinkingLevel;
  }
  if (input.dynamicTools && input.dynamicTools.length > 0) {
    result.dynamicTools = input.dynamicTools;
  }
  if (input.additionalSkillPaths && input.additionalSkillPaths.length > 0) {
    result.additionalSkillPaths = [...input.additionalSkillPaths];
  }

  return result;
}
