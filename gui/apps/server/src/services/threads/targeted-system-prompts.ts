import rawRules from "../../../../../../core/src/runtime/targeted-system-prompts.json" with { type: "json" };

export interface TargetedSystemPromptRule {
  readonly id?: string;
  readonly harnesses?: readonly string[];
  readonly models?: readonly string[];
  readonly rules: readonly string[];
}

const SECTION_HEADING = "## Harness and model rules";
const RULES: readonly TargetedSystemPromptRule[] = rawRules;

export function normalizeTargetedHarness(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^acp-/, "")
    .replace(/-agent$/, "");
}

function matchesPattern(candidate: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  return pattern.endsWith("*")
    ? candidate.startsWith(pattern.slice(0, -1))
    : candidate === pattern;
}

function matchesModel(patterns: readonly string[], rawModel?: string): boolean {
  const model = rawModel?.trim().toLowerCase() ?? "";
  if (!model) return false;
  const candidates = [model];
  const firstSlash = model.indexOf("/");
  if (firstSlash >= 0 && firstSlash + 1 < model.length) {
    candidates.push(model.slice(firstSlash + 1));
  }
  const lastSlash = model.lastIndexOf("/");
  if (lastSlash > firstSlash && lastSlash + 1 < model.length) {
    candidates.push(model.slice(lastSlash + 1));
  }
  return patterns.some((pattern) =>
    candidates.some((candidate) => matchesPattern(candidate, pattern)),
  );
}

export function selectTargetedSystemPromptRules(
  harness?: string,
  model?: string,
  rules: readonly TargetedSystemPromptRule[] = RULES,
): string[] {
  const normalizedHarness = harness ? normalizeTargetedHarness(harness) : "";
  const matched: string[] = [];
  for (const entry of rules) {
    const harnesses = entry.harnesses ?? [];
    const models = entry.models ?? [];
    if (harnesses.length === 0 && models.length === 0) continue;
    const harnessOk =
      harnesses.length === 0 ||
      (normalizedHarness.length > 0 &&
        harnesses.some(
          (target) => normalizeTargetedHarness(target) === normalizedHarness,
        ));
    const modelOk = models.length === 0 || matchesModel(models, model);
    if (!harnessOk || !modelOk) continue;
    for (const rawLine of entry.rules) {
      const line = rawLine.trim();
      if (line) matched.push(line.startsWith("- ") ? line : `- ${line}`);
    }
  }
  return matched;
}

export function appendTargetedSystemPromptRules(
  base: string,
  harness?: string,
  model?: string,
  rules: readonly TargetedSystemPromptRule[] = RULES,
): string {
  if (!base.trim()) return base;
  const lines = selectTargetedSystemPromptRules(harness, model, rules);
  if (lines.length === 0) return base;
  return `${base.trimEnd()}\n\n${SECTION_HEADING}\n\n${lines.join("\n")}`;
}
