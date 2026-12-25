import { toPositiveNumber } from "@cloudroom/plugin-sdk/provider-bridge";

const STANDARD_CONTEXT_WINDOW = 200_000;
const EXTENDED_CONTEXT_WINDOW = 1_000_000;

const ONE_MILLION_MODELS = new Set([
  "best",
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "claude-mythos-5",
  "claude-mythos-5-1",
  "claude-mythos-5-2",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-opus-5-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
  "fable",
]);

const FAMILY_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);

function normalizeModelStem(model: string): string {
  return model.replace(/\[1m\]$/u, "").replace(/-\d{8}$/u, "");
}

export function modelMatchesSelection(
  reportedModel: string,
  selectedModel: string,
): boolean {
  const reported = normalizeModelStem(reportedModel);
  const selected = normalizeModelStem(selectedModel);
  if (reported === selected) return true;
  return (
    FAMILY_ALIASES.has(selected) && reported.startsWith(`claude-${selected}-`)
  );
}

export function resolveLargeClaudeContextWindow(model: string): number | null {
  const withoutDate = model.replace(/-\d{8}$/u, "");
  if (
    model.endsWith("[1m]") ||
    ONE_MILLION_MODELS.has(model) ||
    ONE_MILLION_MODELS.has(withoutDate)
  ) {
    return EXTENDED_CONTEXT_WINDOW;
  }
  return null;
}

export function resolveClaudeModelContextWindowHint(
  selectedModel: string,
): number | null {
  const large = resolveLargeClaudeContextWindow(selectedModel);
  if (large !== null) return large;
  return selectedModel === "default" ? null : STANDARD_CONTEXT_WINDOW;
}

function maxEffectiveWindow(
  entries: ReadonlyArray<readonly [string, number]>,
): number | null {
  let maxWindow: number | null = null;
  for (const [model, reported] of entries) {
    const hint = resolveClaudeModelContextWindowHint(model);
    const effective = hint === null ? reported : Math.max(reported, hint);
    if (maxWindow === null || effective > maxWindow) maxWindow = effective;
  }
  return maxWindow;
}

export function pickModelContextWindow(
  modelUsage: Record<string, { contextWindow: number }> | undefined,
  selectedModel?: string | null,
): number | null {
  if (!modelUsage) return null;
  const valid: Array<readonly [string, number]> = [];
  for (const [model, stats] of Object.entries(modelUsage)) {
    const size = toPositiveNumber(stats.contextWindow);
    if (size !== undefined) valid.push([model, size]);
  }
  if (valid.length === 0) return null;

  // Prefer the thread's selected model so a 1M subagent never inflates a 200k thread.
  if (
    selectedModel &&
    selectedModel !== "default" &&
    selectedModel !== "best"
  ) {
    const matched = valid.filter(([model]) =>
      modelMatchesSelection(model, selectedModel),
    );
    if (matched.length > 0) return maxEffectiveWindow(matched);
  }
  return maxEffectiveWindow(valid);
}

export function inferClaudeContextWindowFromUsage(
  modelContextWindow: number | null,
  usedTokens: number | null,
): number | null {
  if (usedTokens === null) return modelContextWindow;
  const exceedsKnown =
    modelContextWindow === null
      ? usedTokens > STANDARD_CONTEXT_WINDOW
      : usedTokens > modelContextWindow &&
        modelContextWindow < EXTENDED_CONTEXT_WINDOW;
  return exceedsKnown ? EXTENDED_CONTEXT_WINDOW : modelContextWindow;
}
