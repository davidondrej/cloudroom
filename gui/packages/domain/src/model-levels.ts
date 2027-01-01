import type { AvailableModel } from "./providers.js";
import type { ReasoningLevel } from "./prompts.js";
import { newestModel } from "./latest-models.js";

/** Claude and Codex models of about the same level, newest per level (docs/scopes/loop-fallback.md). */
export const MODEL_LEVELS: readonly {
  claude: string;
  claudeModel: string;
  claudeEfforts: readonly ReasoningLevel[];
  codex: string;
  codexModel: string;
}[] = [
  {
    claude: "fable",
    claudeModel: "claude-fable-5-2",
    claudeEfforts: ["low", "medium", "high", "xhigh", "max"],
    codex: "astra",
    codexModel: "gpt-6-astra",
  },
  {
    claude: "opus",
    claudeModel: "claude-opus-5-6",
    claudeEfforts: ["low", "medium", "high", "xhigh", "max"],
    codex: "sol",
    codexModel: "gpt-6.1-sol",
  },
  {
    claude: "sonnet",
    claudeModel: "claude-sonnet-5-6",
    claudeEfforts: ["low", "medium", "high", "max"],
    codex: "terra",
    codexModel: "gpt-6.1-terra",
  },
  {
    claude: "haiku",
    claudeModel: "claude-haiku-5-5",
    claudeEfforts: [],
    codex: "luna",
    codexModel: "gpt-6-luna",
  },
];

/** The newest of the level the other harness lists. An unknown model counts as Opus ↔ Sol. With a Codex catalog, a missing
 *  family leaves the choice to the CLI default; Claude Code runs models it doesn't list. */
export function sameLevelModel(
  model: string,
  fromProviderId: string,
  toProviderId: string,
  availableModels?: readonly AvailableModel[],
): string | null {
  const toCodex = fromProviderId === "claude-code" && toProviderId === "codex";
  if (
    !toCodex &&
    !(fromProviderId === "codex" && toProviderId === "claude-code")
  ) {
    return null;
  }
  const name = model.toLowerCase();
  const level =
    MODEL_LEVELS.find((entry) =>
      name.includes(toCodex ? entry.claude : entry.codex),
    ) ?? MODEL_LEVELS[1]!;
  const [family, known] = toCodex
    ? [level.codex, level.codexModel]
    : [level.claude, level.claudeModel];
  if (!availableModels) return known;
  return (
    newestModel(availableModels.map(({ model }) => model), family) ??
    (toCodex ? null : known)
  );
}
