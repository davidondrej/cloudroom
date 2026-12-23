import { type ReasoningLevel, reasoningLevelValues } from "./prompts.js";
import type { ModelReasoningEffort } from "./providers.js";

const DESCRIPTIONS: Record<ReasoningLevel, string> = {
  none: "No extended thinking",
  low: "Low reasoning effort",
  medium: "Medium reasoning effort",
  high: "High reasoning effort",
  xhigh: "Extra high reasoning effort",
  ultracode:
    "Extra high reasoning effort plus multi-agent workflow orchestration",
  max: "Maximum reasoning effort",
  ultra: "Maximum reasoning with automatic task delegation",
  persistent: "Keep working on long-running tasks",
};

const effort = (reasoningEffort: ReasoningLevel): ModelReasoningEffort => ({
  reasoningEffort,
  description: DESCRIPTIONS[reasoningEffort],
});

export const LOW_REASONING_EFFORT = effort("low");
export const MEDIUM_REASONING_EFFORT = effort("medium");
export const HIGH_REASONING_EFFORT = effort("high");
export const XHIGH_REASONING_EFFORT = effort("xhigh");
export const ULTRACODE_REASONING_EFFORT = effort("ultracode");
export const MAX_REASONING_EFFORT = effort("max");
/** The only level of an ACP agent whose levels Cloudroom couldn't read. */
export const ACP_AGENT_MANAGED_REASONING_EFFORT: ModelReasoningEffort = {
  reasoningEffort: "medium",
  description: "Reasoning effort is managed by the connected ACP agent.",
};

export function reasoningEffortsForLevels(
  wanted: readonly ReasoningLevel[],
): ModelReasoningEffort[] {
  return wanted.map(effort);
}

/** The model's own default (for Claude Code, the user's `effortLevel`), else medium. */
export function defaultReasoningLevel(
  model: { defaultReasoningEffort: ReasoningLevel } | undefined,
): ReasoningLevel {
  return model?.defaultReasoningEffort ?? "medium";
}

/** What a level counts as when a model lacks it. */
const STAND_INS: Partial<Record<ReasoningLevel, ReasoningLevel>> = {
  ultracode: "xhigh",
  persistent: "max",
};

/** The offered level closest to the current one. */
export function reconcileReasoningLevel(
  current: ReasoningLevel,
  offered: readonly ReasoningLevel[],
): ReasoningLevel {
  if (offered.includes(current)) return current;

  const target = reasoningLevelValues.indexOf(STAND_INS[current] ?? current);
  const distance = (level: ReasoningLevel) =>
    Math.abs(reasoningLevelValues.indexOf(level) - target);
  // Highest first, so a tie goes to the higher level. "persistent" is opt-in.
  const [closest = offered[0]] = reasoningLevelValues
    .filter((level) => level !== "persistent" && offered.includes(level))
    .reverse()
    .sort((a, b) => distance(a) - distance(b));
  if (closest) return closest;
  throw new Error(
    "reconcileReasoningLevel requires at least one supported level",
  );
}
