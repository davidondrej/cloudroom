import { reasoningLevelValues, type ReasoningLevel } from "./shared-types.js";

export function reconcileReasoningLevel(
  previous: ReasoningLevel,
  supported: readonly ReasoningLevel[],
): ReasoningLevel {
  if (supported.length === 0) {
    throw new Error(
      "reconcileReasoningLevel requires at least one supported level",
    );
  }
  if (supported.includes(previous)) return previous;

  // Persistent is opt-in. Never select it as the nearest effort.
  const ordinary = supported.filter((level) => level !== "persistent");
  if (!ordinary.length) return supported[0];
  const effectivePrevious =
    previous === "ultracode"
      ? "xhigh"
      : previous === "persistent"
        ? "max"
        : previous;
  if (supported.includes(effectivePrevious)) return effectivePrevious;

  const previousRank = reasoningRank(effectivePrevious);
  let bestLevel = ordinary[0];
  let bestDistance = Math.abs(reasoningRank(bestLevel) - previousRank);
  for (const candidate of ordinary.slice(1)) {
    const distance = Math.abs(reasoningRank(candidate) - previousRank);
    if (distance < bestDistance) {
      bestLevel = candidate;
      bestDistance = distance;
      continue;
    }
    if (
      distance === bestDistance &&
      reasoningRank(candidate) > reasoningRank(bestLevel)
    ) {
      bestLevel = candidate;
    }
  }
  return bestLevel;
}

function reasoningRank(level: ReasoningLevel): number {
  return reasoningLevelValues.indexOf(level);
}

/** A new thread's level when nobody picked or remembered one: the model's own
 *  default (Claude Code reports the user's `effortLevel` here), else medium. */
export function defaultReasoningLevel(
  model: { defaultReasoningEffort: ReasoningLevel } | undefined,
): ReasoningLevel {
  return model?.defaultReasoningEffort ?? "medium";
}
