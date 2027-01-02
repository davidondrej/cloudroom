import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  HIGH_REASONING_EFFORT,
  LOW_REASONING_EFFORT,
  MAX_REASONING_EFFORT,
  MEDIUM_REASONING_EFFORT,
  ULTRACODE_REASONING_EFFORT,
  XHIGH_REASONING_EFFORT,
  experimental_withVersions as withVersions,
  type AvailableModel,
  type ModelReasoningEffort,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  CLAUDE_CODE_ACTIVE_CATALOG,
  CLAUDE_XHIGH_CAPABLE_REASONING_EFFORTS,
  DEFAULT_CLAUDE_CODE_MODEL,
  cloneReasoningEfforts,
  type ClaudeCodeCatalogEntry,
} from "./model-catalog.js";
import { claudeModelLabel } from "./model-catalog-data.js";

type EffortProfile = "xhigh" | "sonnet" | "haiku";

const EFFORT_PROFILES: Readonly<
  Record<EffortProfile, readonly ModelReasoningEffort[]>
> = {
  haiku: [LOW_REASONING_EFFORT],
  sonnet: [
    LOW_REASONING_EFFORT,
    MEDIUM_REASONING_EFFORT,
    HIGH_REASONING_EFFORT,
    MAX_REASONING_EFFORT,
  ],
  xhigh: CLAUDE_XHIGH_CAPABLE_REASONING_EFFORTS,
};

const DISCOVERED_EFFORT_EXPANSION: Readonly<
  Record<string, readonly ModelReasoningEffort[]>
> = {
  high: [HIGH_REASONING_EFFORT],
  low: [LOW_REASONING_EFFORT],
  max: [MAX_REASONING_EFFORT],
  medium: [MEDIUM_REASONING_EFFORT],
  xhigh: [XHIGH_REASONING_EFFORT, ULTRACODE_REASONING_EFFORT],
};

type SelectedOnlySpec = readonly [
  model: string,
  displayName: string,
  profile: EffortProfile,
  defaultEffort: AvailableModel["defaultReasoningEffort"],
  description: string,
];

const SELECTED_ONLY_SPECS: readonly SelectedOnlySpec[] = [
  [
    "claude-sonnet-4-6[1m]",
    "Sonnet 4.6 (1M)",
    "sonnet",
    "medium",
    "Sonnet 4.6 with 1M context for long coding sessions",
  ],
  [
    "claude-sonnet-4-6",
    "Sonnet 4.6",
    "sonnet",
    "medium",
    "Sonnet 4.6 for everyday coding tasks",
  ],
  [
    "claude-haiku-4-5",
    "Haiku 4.5",
    "haiku",
    "low",
    "Haiku 4.5 for quick answers",
  ],
  [
    "claude-opus-4-8",
    "Opus 4.8 (Legacy)",
    "xhigh",
    "high",
    "Legacy Opus 4.8 model retained for existing non-1M selections",
  ],
  [
    "claude-opus-4-7",
    "Opus 4.7 (Legacy)",
    "xhigh",
    "medium",
    "Legacy Opus 4.7 model retained for existing non-1M selections",
  ],
  [
    "claude-opus-4-6[1m]",
    "Opus 4.6 (1M, Legacy)",
    "sonnet",
    "medium",
    "Legacy Opus 4.6 1M model retained for existing selections",
  ],
  [
    "claude-opus-4-6",
    "Opus 4.6 (Legacy)",
    "sonnet",
    "medium",
    "Legacy Opus 4.6 model retained for existing selections",
  ],
  [
    "best",
    "Best Alias",
    "xhigh",
    "high",
    "Moving best alias retained for existing selections; resolves to the current Fable model where available",
  ],
  [
    "fable",
    "Fable Alias",
    "xhigh",
    "high",
    "Moving Fable alias retained for existing selections; resolves to the current Claude Fable model",
  ],
  [
    "opus[1m]",
    "Opus Alias (1M, Current)",
    "xhigh",
    "high",
    "Moving Opus 1M alias accepted by Claude Code; resolves to the current Opus 1M model",
  ],
  [
    "opus",
    "Opus Alias (Current)",
    "xhigh",
    "high",
    "Moving Opus alias accepted by Claude Code; resolves to the current Opus model",
  ],
  [
    "sonnet[1m]",
    "Sonnet Alias (1M, Legacy)",
    "sonnet",
    "medium",
    "Legacy moving Sonnet 1M alias retained for existing selections",
  ],
  [
    "sonnet",
    "Sonnet Alias (Legacy)",
    "sonnet",
    "medium",
    "Legacy moving Sonnet alias retained for existing selections",
  ],
  [
    "haiku",
    "Haiku Alias (Legacy)",
    "haiku",
    "low",
    "Legacy moving Haiku alias retained for existing selections",
  ],
];

const SELECTED_ONLY_CATALOG: readonly ClaudeCodeCatalogEntry[] =
  SELECTED_ONLY_SPECS.map(
    ([model, displayName, profile, defaultReasoningEffort, description]) => ({
      defaultReasoningEffort,
      description,
      displayName,
      id: model,
      model,
      supportedReasoningEfforts: EFFORT_PROFILES[profile],
    }),
  );

function materializeCatalogEntry(
  entry: ClaudeCodeCatalogEntry,
  displayNameOverride?: string,
): AvailableModel {
  return {
    defaultReasoningEffort: entry.defaultReasoningEffort,
    description: entry.description,
    displayName: displayNameOverride ?? entry.displayName,
    id: entry.id,
    isDefault: false,
    model: entry.model,
    supportedReasoningEfforts: cloneReasoningEfforts(
      entry.supportedReasoningEfforts,
    ),
  };
}

function resolveDisplayLabel(info: ModelInfo): string {
  const parsed = claudeModelLabel(info.resolvedModel ?? info.value);
  if (parsed !== null) return parsed;
  const heading = info.description.split(" · ")[0] ?? "";
  const prefix = `${info.displayName} `;
  if (
    heading.startsWith(prefix) &&
    /^\d+(\.\d+)*$/u.test(heading.slice(prefix.length))
  ) {
    return heading;
  }
  return info.displayName;
}

function materializeDiscoveredEntry(info: ModelInfo): AvailableModel {
  const expanded =
    info.supportedEffortLevels && info.supportedEffortLevels.length > 0
      ? info.supportedEffortLevels.flatMap(
          (level) => DISCOVERED_EFFORT_EXPANSION[level] ?? [],
        )
      : [LOW_REASONING_EFFORT];
  const efforts = cloneReasoningEfforts(expanded);
  const available = new Set(efforts.map((effort) => effort.reasoningEffort));
  const defaultReasoningEffort = available.has("high")
    ? "high"
    : available.has("medium")
      ? "medium"
      : (efforts[0]?.reasoningEffort ?? "low");
  const modelId = info.resolvedModel ?? info.value;

  return {
    defaultReasoningEffort,
    description: info.description,
    displayName: resolveDisplayLabel(info),
    id: modelId,
    isDefault: false,
    model: modelId,
    supportedReasoningEfforts: efforts,
  };
}

function chooseDefaultModelId(
  models: readonly AvailableModel[],
  discovered: readonly ModelInfo[],
): string | undefined {
  const present = new Set(models.map((item) => item.model));
  const cliDefault = discovered.find(
    (entry) => entry.value === "default",
  )?.resolvedModel;
  if (cliDefault && present.has(cliDefault)) return cliDefault;
  if (present.has(DEFAULT_CLAUDE_CODE_MODEL)) return DEFAULT_CLAUDE_CODE_MODEL;
  return models[0]?.model;
}

interface ClaudeCodeModelsOutput {
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
}

export function buildClaudeCodeModels(
  discoveredModels: readonly ModelInfo[],
): ClaudeCodeModelsOutput {
  const builtIn = CLAUDE_CODE_ACTIVE_CATALOG.map((entry) =>
    materializeCatalogEntry(entry),
  );
  const includedIds = new Set(builtIn.map((item) => item.model));

  const discovered = [
    ...discoveredModels.filter((item) => item.value !== "default"),
    ...discoveredModels.filter((item) => item.value === "default"),
  ].flatMap((item) => {
    const resolvedId = item.resolvedModel ?? item.value;
    if (includedIds.has(resolvedId)) return [];
    includedIds.add(resolvedId);
    return [materializeDiscoveredEntry(item)];
  });
  // A version the catalog lacks goes above the older ones of its family (ADR 20261227-223000); others go last.
  const versions = withVersions(builtIn, discovered);
  const activeModels = [
    ...versions,
    ...discovered.filter((item) => !versions.includes(item)),
  ];

  const discoveredIds = new Set<string>();
  const resolvedByAlias = new Map<string, string>();
  for (const item of discoveredModels) {
    discoveredIds.add(item.value);
    if (item.resolvedModel) {
      discoveredIds.add(item.resolvedModel);
      resolvedByAlias.set(item.value, item.resolvedModel);
    }
  }

  const selectedOnlyModels: AvailableModel[] = [];
  for (const entry of SELECTED_ONLY_CATALOG) {
    if (!discoveredIds.has(entry.model) || includedIds.has(entry.model)) {
      continue;
    }
    const resolvedTarget = resolvedByAlias.get(entry.model);
    const aliasLabel =
      resolvedTarget && !entry.model.startsWith("claude-")
        ? claudeModelLabel(resolvedTarget, "alias")
        : null;
    selectedOnlyModels.push(
      materializeCatalogEntry(entry, aliasLabel ?? undefined),
    );
  }

  const defaultId = chooseDefaultModelId(activeModels, discoveredModels);
  return {
    models: activeModels.map((item) =>
      item.model === defaultId ? { ...item, isDefault: true } : item,
    ),
    selectedOnlyModels,
  };
}

export interface ClaudeEffortSettings {
  effortLevel?: unknown;
  modelSettings?: Record<string, { effortLevel?: unknown } | null | undefined>;
}

// Match the user's Claude Code effort setting (`modelSettings[<model>]`, else
// `effortLevel`) as default when supported by that model (#656).
export function applyClaudeEffortSettings(
  catalog: ClaudeCodeModelsOutput,
  settings: ClaudeEffortSettings,
  discoveredModels: readonly ModelInfo[] = [],
): ClaudeCodeModelsOutput {
  const resolvedByValue = new Map<string, string>();
  for (const item of discoveredModels) {
    if (item.resolvedModel) resolvedByValue.set(item.value, item.resolvedModel);
  }

  const withUserDefault = (entry: AvailableModel): AvailableModel => {
    const target = resolvedByValue.get(entry.model) ?? entry.model;
    const baseKey = target.replace(/\[1m\]$/u, "");
    const configured =
      settings.modelSettings?.[baseKey]?.effortLevel ?? settings.effortLevel;
    const supported = entry.supportedReasoningEfforts.find(
      (item) => item.reasoningEffort === configured,
    );
    return supported
      ? { ...entry, defaultReasoningEffort: supported.reasoningEffort }
      : entry;
  };

  return {
    models: catalog.models.map(withUserDefault),
    selectedOnlyModels: catalog.selectedOnlyModels.map(withUserDefault),
  };
}
