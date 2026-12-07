import {
  ACP_AGENT_MANAGED_REASONING_EFFORT,
  reasoningLevelValues,
} from "@cloudroom/domain";
import type { AvailableModel, ReasoningLevel, ServiceTier } from "@cloudroom/domain";
import {
  isLocalProviderId,
  resolveLocalModelDisplayName,
} from "@cloudroom/process-utils/local-models";
import type { AcpConfigOption, AcpSessionModels } from "../wire.js";

interface RawAgentModel {
  id: string;
  displayName: string;
  isDefault?: true;
}

export const ACP_NATIVE_REASONING_EFFORTS: AvailableModel["supportedReasoningEfforts"] =
  [ACP_AGENT_MANAGED_REASONING_EFFORT];

export interface AcpNativeReasoningSupport {
  supportedReasoningEfforts: AvailableModel["supportedReasoningEfforts"];
  defaultReasoningEffort: ReasoningLevel;
}

interface AgentModelVariant extends RawAgentModel {
  effort: ReasoningLevel;
  effortToken: string | undefined;
  fast: boolean;
  thinking: boolean;
}

const MODEL_LINE_PATTERN = /^(\S+) - (.+)$/;
const BARE_PROVIDER_MODEL_LINE_PATTERN = /^\S+\/\S+$/;
const BULLETED_MODEL_LINE_PATTERN = /^[*-]\s+(\S+)(?:\s+\(([^)]*)\))?$/u;

const EFFORT_TOKENS: ReadonlyArray<readonly [string, ReasoningLevel]> = [
  ["extra-high", "xhigh"],
  ["medium", "medium"],
  ["xhigh", "xhigh"],
  ["high", "high"],
  ["low", "low"],
  ["max", "max"],
  ["none", "none"],
];

const FAST_TAIL = "-fast";
const THINKING_TOKEN = "thinking";

export interface AgentModelCatalog {
  models: AvailableModel[];
  /** Set only when the CLI marked a model "(default)", like Grok's `* grok-4.7 (default)`. */
  cliDefaultModelId?: string;
  resolveVariant(args: {
    model: string;
    reasoningLevel?: ReasoningLevel;
    serviceTier?: ServiceTier;
  }): string | undefined;
}

export function parseAgentModelLines(stdout: string): RawAgentModel[] {
  const models: RawAgentModel[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    const match = MODEL_LINE_PATTERN.exec(trimmed);
    if (!match) {
      const bulletMatch = BULLETED_MODEL_LINE_PATTERN.exec(trimmed);
      if (bulletMatch) {
        const [, id, note] = bulletMatch;
        models.push({
          id,
          displayName: id,
          ...(note === "default" ? { isDefault: true as const } : {}),
        });
        continue;
      }
      if (BARE_PROVIDER_MODEL_LINE_PATTERN.test(trimmed)) {
        models.push({ id: trimmed, displayName: trimmed });
      }
      continue;
    }
    const [, id, displayName] = match;
    models.push({ id, displayName });
  }
  return models;
}

export function findAcpModelConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
): AcpConfigOption | undefined {
  const options = configOptions ?? [];
  // fx 0.0.14+ also tags its "provider" select as category "model", ahead of the real "model" select.
  return (
    options.find(
      (option) => option.category === "model" && option.id === "model",
    ) ??
    options.find((option) => option.category === "model") ??
    options.find((option) => option.id === "model")
  );
}

export function findAcpThoughtLevelConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
): AcpConfigOption | undefined {
  return (configOptions ?? []).find(
    (option) => option.category === "thought_level",
  );
}

const ACP_NATIVE_REASONING_LEVEL_BY_VALUE: Readonly<
  Partial<Record<string, ReasoningLevel>>
> = {
  none: "none",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  ultracode: "ultracode",
  max: "max",
  ultra: "ultra",
};

const ACP_NATIVE_REASONING_VALUE_CANDIDATES_BY_LEVEL: Readonly<
  Partial<Record<ReasoningLevel, readonly string[]>>
> = {
  none: ["none"],
  low: ["low", "minimal"],
  medium: ["medium"],
  high: ["high"],
  xhigh: ["xhigh"],
  ultracode: ["ultracode", "xhigh"],
  max: ["max", "xhigh"],
  ultra: ["ultra", "max"],
};

function acpNativeValueToReasoningLevel(
  value: string | undefined,
): ReasoningLevel | undefined {
  return value === undefined
    ? undefined
    : ACP_NATIVE_REASONING_LEVEL_BY_VALUE[value];
}

export function acpNativeReasoningLevelToValue(
  level: ReasoningLevel,
  thoughtLevelOption: AcpConfigOption,
): string | undefined {
  const candidateValues = ACP_NATIVE_REASONING_VALUE_CANDIDATES_BY_LEVEL[level];
  if (candidateValues === undefined) {
    return undefined;
  }
  const values = new Set(
    (thoughtLevelOption.options ?? []).map((o) => o.value),
  );
  return candidateValues.find((value) => values.has(value));
}

export function buildAcpNativeReasoningSupport(
  thoughtLevelOption: AcpConfigOption | undefined,
): AcpNativeReasoningSupport {
  const options = thoughtLevelOption?.options ?? [];
  const seen = new Set<ReasoningLevel>();
  const matchedValueByLevel = new Map<ReasoningLevel, string>();
  const supportedReasoningEfforts: AvailableModel["supportedReasoningEfforts"] =
    [];
  for (const option of options) {
    const level = acpNativeValueToReasoningLevel(option.value);
    if (level === undefined) {
      continue;
    }
    if (seen.has(level)) {
      const previousValue = matchedValueByLevel.get(level);
      if (previousValue !== level && option.value === level) {
        const effort = supportedReasoningEfforts.find(
          (candidate) => candidate.reasoningEffort === level,
        );
        if (effort) {
          effort.description = option.name ?? option.value;
        }
        matchedValueByLevel.set(level, option.value);
      }
      continue;
    }
    seen.add(level);
    matchedValueByLevel.set(level, option.value);
    supportedReasoningEfforts.push({
      reasoningEffort: level,
      description: option.name ?? option.value,
    });
  }
  supportedReasoningEfforts.sort(
    (a, b) =>
      reasoningLevelValues.indexOf(a.reasoningEffort) -
      reasoningLevelValues.indexOf(b.reasoningEffort),
  );
  if (supportedReasoningEfforts.length === 0) {
    return {
      supportedReasoningEfforts:
        thoughtLevelOption === undefined ? ACP_NATIVE_REASONING_EFFORTS : [],
      defaultReasoningEffort: "medium",
    };
  }
  const currentLevel = acpNativeValueToReasoningLevel(
    thoughtLevelOption?.currentValue,
  );
  const supportedLevels = supportedReasoningEfforts.map(
    (effort) => effort.reasoningEffort,
  );
  return {
    supportedReasoningEfforts,
    defaultReasoningEffort:
      currentLevel !== undefined && supportedLevels.includes(currentLevel)
        ? currentLevel
        : supportedReasoningEfforts[0].reasoningEffort,
  };
}

const MODEL_ID_WORDS: Readonly<Record<string, string>> = {
  gpt: "GPT",
  glm: "GLM",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  mimo: "MiMo",
};

// fx names models by raw id: "moonshotai/kimi-k3.1-pro" -> "Kimi K3.1 Pro".
function configOptionModelName(
  value: string,
  name: string | undefined,
): string {
  if ((name ?? value) !== value || !value.includes("/")) {
    return name ?? value;
  }
  return value
    .slice(value.indexOf("/") + 1)
    .split("-")
    .map(
      (word) =>
        MODEL_ID_WORDS[word] ??
        (/^o\d/.test(word)
          ? word
          : word.charAt(0).toUpperCase() + word.slice(1)),
    )
    .join(" ")
    .replace(/^GPT (?=\d)/, "GPT-");
}

export function buildModelCatalogFromConfigOptions(
  modelOption: AcpConfigOption | undefined,
  reasoningByModel?: ReadonlyMap<string, AcpNativeReasoningSupport>,
): AvailableModel[] {
  const options = modelOption?.options ?? [];
  if (options.length === 0) {
    return [];
  }
  const currentValue = modelOption?.currentValue;
  const models = options.map((option, index): AvailableModel => {
    const isDefault =
      currentValue !== undefined ? option.value === currentValue : index === 0;
    const reasoning = reasoningByModel?.get(option.value) ?? {
      supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
      defaultReasoningEffort: "medium" as ReasoningLevel,
    };
    return {
      id: option.value,
      model: option.value,
      displayName: configOptionModelName(option.value, option.name),
      description: "",
      supportedReasoningEfforts: reasoning.supportedReasoningEfforts,
      defaultReasoningEffort: reasoning.defaultReasoningEffort,
      isDefault,
    };
  });
  return models.some((model) => model.isDefault)
    ? models
    : models.map((model, index) =>
        index === 0 ? { ...model, isDefault: true } : model,
      );
}

function stripLocalProviderPrefix(modelId: string): string {
  const parts = modelId.split(":");
  if (
    parts[0]?.toLowerCase() === "custom" &&
    parts[1] &&
    isLocalProviderId(parts[1]) &&
    parts.length >= 3
  ) {
    return parts.slice(2).join(":");
  }
  if (parts.length >= 2 && isLocalProviderId(parts[0])) {
    return parts.slice(1).join(":");
  }
  return modelId;
}

function sessionModelDisplayName(
  model: NonNullable<AcpSessionModels["availableModels"]>[number],
  localOnly: boolean,
): string {
  const name = model.name ?? model.modelId;
  const split = name.indexOf(" · ");
  const provider = name.slice(0, split);
  const hasProviderPrefix =
    split > 0 && model.description?.startsWith(`Provider: ${provider}`);
  const baseName = hasProviderPrefix ? name.slice(split + 3) : name;
  if (localOnly) {
    const strippedId = stripLocalProviderPrefix(model.modelId);
    const rawName = hasProviderPrefix
      ? baseName
      : stripLocalProviderPrefix(baseName);
    const fallbackName = rawName !== strippedId ? rawName : undefined;
    return resolveLocalModelDisplayName(strippedId, fallbackName);
  }
  return hasProviderPrefix ? `${baseName} (${provider})` : name;
}

function sessionModelRouteProvider(
  model: NonNullable<AcpSessionModels["availableModels"]>[number],
): string | undefined {
  const descMatch = model.description?.match(/^Provider:\s*([^\s,;|]+)/u);
  if (descMatch?.[1]) return descMatch[1];
  const parts = model.modelId.split(":");
  if (parts[0] === "custom" && parts[1]) return parts[1];
  if (parts.length >= 2 && isLocalProviderId(parts[0])) return parts[0];
  return undefined;
}

export function buildModelCatalogFromSessionModels(
  sessionModels: AcpSessionModels | undefined,
): AvailableModel[] {
  const availableModels = sessionModels?.availableModels ?? [];
  if (availableModels.length === 0) {
    return [];
  }
  const currentModelId = sessionModels?.currentModelId;
  const models = availableModels.map((model, index): AvailableModel => {
    const isDefault =
      currentModelId !== undefined
        ? model.modelId === currentModelId
        : index === 0;
    const routeProviderId = sessionModelRouteProvider(model);
    const localOnly =
      isLocalProviderId(routeProviderId) || isLocalProviderId(model.modelId);
    return {
      id: model.modelId,
      model: model.modelId,
      displayName: sessionModelDisplayName(model, localOnly),
      ...(routeProviderId ? { routeProviderId } : {}),
      description: model.description ?? "",
      supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
      defaultReasoningEffort: "medium",
      isDefault,
      ...(localOnly ? { localOnly: true } : {}),
    };
  });
  const deduped = dedupeLocalSessionModels(models);
  return deduped.some((model) => model.isDefault)
    ? deduped
    : deduped.map((model, index) =>
        index === 0 ? { ...model, isDefault: true } : model,
      );
}

/**
 * Hermes lists each model of a `providers:` local engine twice, as `llamacpp:<id>` and
 * `custom:llamacpp:<id>`, and both get the same display name. Only the `custom:` form reaches
 * the local server (the bare form went to the default cloud provider in a real run), so keep
 * one row per engine and model, preferring `custom:`, and carry the current-model mark over.
 */
function dedupeLocalSessionModels(models: AvailableModel[]): AvailableModel[] {
  const keyOf = (model: AvailableModel): string | null => {
    if (!model.localOnly) return null;
    const provider = (model.routeProviderId ?? "").toLowerCase().replace(/^custom:/u, "");
    return `${provider}/${stripLocalProviderPrefix(model.id).toLowerCase()}`;
  };
  const isCustom = (model: AvailableModel) => model.id.toLowerCase().startsWith("custom:");
  const groups = new Map<string, AvailableModel[]>();
  for (const model of models) {
    const key = keyOf(model);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), model]);
  }
  const keep = new Map<string, AvailableModel>();
  for (const [key, group] of groups) {
    const kept = group.find(isCustom) ?? group[0]!;
    const isDefault = group.some((model) => model.isDefault);
    keep.set(key, kept.isDefault === isDefault ? kept : { ...kept, isDefault });
  }
  const out: AvailableModel[] = [];
  const placed = new Set<string>();
  for (const model of models) {
    const key = keyOf(model);
    if (key === null) {
      out.push(model);
    } else if (!placed.has(key)) {
      placed.add(key);
      out.push(keep.get(key)!);
    }
  }
  return out;
}

function splitVariant(id: string): {
  familyKey: string;
  effort: ReasoningLevel;
  effortToken: string | undefined;
  fast: boolean;
  thinking: boolean;
} {
  let rest = id;
  let fast = false;
  if (rest.endsWith(FAST_TAIL)) {
    fast = true;
    rest = rest.slice(0, -FAST_TAIL.length);
  }
  let thinking = false;
  if (rest.endsWith(`-${THINKING_TOKEN}`)) {
    thinking = true;
    rest = rest.slice(0, -(THINKING_TOKEN.length + 1));
  } else if (rest.includes(`-${THINKING_TOKEN}-`)) {
    thinking = true;
    rest = rest.replace(`-${THINKING_TOKEN}-`, "-");
  }
  for (const [token, effort] of EFFORT_TOKENS) {
    if (rest.endsWith(`-${token}`)) {
      return {
        familyKey: rest.slice(0, -(token.length + 1)),
        effort,
        effortToken: token,
        fast,
        thinking,
      };
    }
  }
  return {
    familyKey: rest,
    effort: "medium",
    effortToken: undefined,
    fast,
    thinking,
  };
}

export function agentModelFamilyId(id: string): string {
  return splitVariant(id).familyKey;
}

const EFFORT_DISPLAY_WORDS: Readonly<Record<string, string>> = {
  "extra-high": "Extra High",
  medium: "Medium",
  xhigh: "Extra High",
  high: "High",
  low: "Low",
  max: "Max",
  ultra: "Ultra",
  none: "None",
};

function familyDisplayName(
  displayName: string,
  effortToken: string | undefined,
): string {
  const word = effortToken ? EFFORT_DISPLAY_WORDS[effortToken] : undefined;
  if (!word) {
    return cleanDisplayName(displayName);
  }
  return cleanDisplayName(
    displayName.replace(new RegExp(`(^|\\s)${word}(?=\\s|$)`), "$1"),
  );
}

function cleanDisplayName(name: string): string {
  return name
    .replace(/\s*\((?:NO ZDR|default|current)\)/gi, "")
    .replace(/(^|\s)(?:1M|Thinking)(?=\s|$)/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

interface VariantTier {
  normal?: string;
  fast?: string;
}

export function buildAgentModelCatalog(
  rawModels: readonly RawAgentModel[],
): AgentModelCatalog | null {
  const families = new Map<string, AgentModelVariant[]>();
  for (const raw of rawModels) {
    const { familyKey, effort, effortToken, fast, thinking } = splitVariant(
      raw.id,
    );
    const members = families.get(familyKey) ?? [];
    members.push({ ...raw, effort, effortToken, fast, thinking });
    families.set(familyKey, members);
  }
  if (families.size === 0) {
    return null;
  }

  const models: AvailableModel[] = [];
  const variantsByFamilyId = new Map<
    string,
    Map<ReasoningLevel, VariantTier>
  >();
  const defaultEffortByFamilyId = new Map<string, ReasoningLevel>();
  let cliDefaultModelId: string | undefined;
  for (const members of families.values()) {
    const hasThinking = members.some((m) => m.thinking);
    const leveled = members.map((member) => ({
      member,
      level: member.thinking
        ? member.effort
        : hasThinking
          ? ("none" as ReasoningLevel)
          : member.effort,
    }));

    const byLevel = new Map<ReasoningLevel, VariantTier>();
    const repEffortByCell = new Map<string, ReasoningLevel>();
    for (const { member, level } of leveled) {
      const slot: keyof VariantTier = member.fast ? "fast" : "normal";
      const tier = byLevel.get(level) ?? {};
      const cellKey = `${level}:${slot}`;
      const upgradesNoneRep =
        level === "none" &&
        member.effort === "medium" &&
        repEffortByCell.get(cellKey) !== "medium";
      if (tier[slot] === undefined || upgradesNoneRep) {
        tier[slot] = member.id;
        repEffortByCell.set(cellKey, member.effort);
        byLevel.set(level, tier);
      }
    }

    const nonFast = leveled.filter((entry) => !entry.member.fast);
    const pool = nonFast.length > 0 ? nonFast : leveled;
    const defaultEntry =
      pool.find((entry) => entry.level === "medium") ??
      pool.find((entry) => entry.level !== "none") ??
      pool[0];
    const defaultVariant = defaultEntry.member;

    const levelsInLadderOrder = [...byLevel.keys()].sort(
      (a, b) =>
        reasoningLevelValues.indexOf(a) - reasoningLevelValues.indexOf(b),
    );
    const nameByLevel = new Map<ReasoningLevel, string>();
    for (const { member, level } of leveled) {
      if (!nameByLevel.has(level)) {
        nameByLevel.set(level, member.displayName);
      }
    }

    models.push({
      id: defaultVariant.id,
      model: defaultVariant.id,
      displayName: familyDisplayName(
        defaultVariant.displayName,
        defaultVariant.effortToken,
      ),
      description: "",
      supportedReasoningEfforts: levelsInLadderOrder.map((level) => ({
        reasoningEffort: level,
        description: nameByLevel.get(level) ?? "",
      })),
      defaultReasoningEffort: defaultEntry.level,
      isDefault: models.length === 0,
    });
    // Only an exact match: a marked -fast variant would launch its family's normal variant.
    if (defaultVariant.isDefault) {
      cliDefaultModelId = defaultVariant.id;
    }
    variantsByFamilyId.set(defaultVariant.id, byLevel);
    defaultEffortByFamilyId.set(defaultVariant.id, defaultEntry.level);
  }

  return {
    models,
    ...(cliDefaultModelId === undefined ? {} : { cliDefaultModelId }),
    resolveVariant({ model, reasoningLevel, serviceTier }) {
      const byLevel = variantsByFamilyId.get(model);
      if (!byLevel) {
        return undefined;
      }
      const level = reasoningLevel ?? defaultEffortByFamilyId.get(model);
      const tier = level === undefined ? undefined : byLevel.get(level);
      if (!tier) {
        return undefined;
      }
      if (serviceTier === "fast" && tier.fast !== undefined) {
        return tier.fast;
      }
      return tier.normal ?? tier.fast;
    },
  };
}

interface SplitPrimaryModelsResult {
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
}

export function splitPrimaryModels(
  catalogModels: readonly AvailableModel[],
  primaryModels: readonly string[],
): SplitPrimaryModelsResult {
  const primaryIds = new Set(primaryModels);
  const modelsById = new Map(catalogModels.map((model) => [model.id, model]));
  const models = primaryModels.flatMap((id) => {
    const model = modelsById.get(id);
    return model ? [model] : [];
  });
  if (models.length === 0) {
    return { models: [...catalogModels], selectedOnlyModels: [] };
  }
  const selectedOnlyModels = catalogModels.filter(
    (model) => !primaryIds.has(model.id),
  );
  if (models.some((model) => model.isDefault)) {
    return {
      models,
      selectedOnlyModels: selectedOnlyModels.map((model) =>
        model.isDefault ? { ...model, isDefault: false } : model,
      ),
    };
  }
  return {
    models: models.map((model, index) =>
      index === 0 ? { ...model, isDefault: true } : model,
    ),
    selectedOnlyModels: selectedOnlyModels.map((model) =>
      model.isDefault ? { ...model, isDefault: false } : model,
    ),
  };
}
