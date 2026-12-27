import type { AvailableModel } from "./providers.js";
import type { ReasoningLevel } from "./prompts.js";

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
    claudeModel: "claude-opus-5-5",
    claudeEfforts: ["low", "medium", "high", "xhigh", "max"],
    codex: "sol",
    codexModel: "gpt-6.1-sol",
  },
  {
    claude: "sonnet",
    claudeModel: "claude-sonnet-5-5",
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

/** An unknown model counts as Opus ↔ Sol. With a Codex catalog, a missing family leaves the choice to the CLI default. */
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
  if (!toCodex) return level.claudeModel;
  if (!availableModels) return level.codexModel;
  return newestModel(availableModels.map(({ model }) => model), level.codex);
}

const FAMILY = /^(?:(?:gpt|gemini)-\d+(?:\.\d+)*-([a-z]+)|claude-([a-z]+)-\d+(?:-\d{1,2})?(?:-\d{8})?|([a-z]+))(\[1m\])?$/;

/** The Cloudroom harness's default model, and where Never Stop bridges to. */
export const NEVER_STOP_DEFAULT_MODEL = "cloudroom/deepseek-v4.1-flash-1214";
/** "Auto" until 2026-12-27. Saved chats, loops, and defaults still hold its ID. */
export const RETIRED_AUTO_MODEL = "cloudroom/cloudroom-agent";
export const currentModel = (model: string): string =>
  model === RETIRED_AUTO_MODEL ? NEVER_STOP_DEFAULT_MODEL : model;

/** The model a pick runs as (ADR 20261214-222358). A bare family ("astra") is the newest of it the harness lists. A
 *  followed version (a loop's, unless pinned) moves only up, to a newer one of its family in the same context size:
 *  catalogs leave out models that still run (claude-opus-5-5), so a missing one is never a reason to go down. Any
 *  other pick, an unknown family, or one the list lacks stays as it is. */
export function followModel(model: string, listed: readonly string[], follow = false): string {
  if (model === RETIRED_AUTO_MODEL) return currentModel(model);
  const match = FAMILY.exec(model);
  const family = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!family) return model;
  const sized = match?.[4] ? listed.filter((id) => id.endsWith("[1m]")) : listed;
  if (match?.[3]) return newestModel(sized, family) ?? model;
  if (!follow) return model;
  const newest = newestModel(listed.filter((id) => id.endsWith("[1m]") === Boolean(match?.[4])), family);
  return newest && newestModel([model, newest], family) === newest ? newest : model;
}

/** The newest model of a family ("astra", "opus", "neon") in a harness's own list: gpt-6.2-astra beats gpt-6-astra, and a 1M twin wins a tie. */
export function newestModel(models: readonly string[], family: string): string | null {
  const pattern = new RegExp(`^(?:(?:gpt|gemini)-(\\d+(?:\\.\\d+)*)-${family}|claude-${family}-(\\d+(?:-\\d{1,2})?)(?:-\\d{8})?)(\\[1m\\])?$`);
  let best: { id: string; score: number } | null = null;
  for (const id of models) {
    const match = pattern.exec(id);
    if (!match) continue;
    const [major = 0, minor = 0, patch = 0] = (match[1] ?? match[2]!).split(/[.-]/).map(Number);
    const score = ((major * 1000 + minor) * 1000 + patch) * 2 + (match[3] ? 1 : 0);
    if (!best || score > best.score) best = { id, score };
  }
  return best?.id ?? null;
}
