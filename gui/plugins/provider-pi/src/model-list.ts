import {
  HIGH_REASONING_EFFORT,
  LOW_REASONING_EFFORT,
  MAX_REASONING_EFFORT,
  MEDIUM_REASONING_EFFORT,
  XHIGH_REASONING_EFFORT,
  experimental_isLocalProviderId as isLocalProviderId,
  type AvailableModel,
  type ModelReasoningEffort,
} from "@cloudroom/plugin-sdk/provider-bridge";

const NO_THINKING_EFFORT: ModelReasoningEffort = {
  reasoningEffort: "none",
  description: "No extended thinking",
};

const THINKING_EFFORT_ORDER: ReadonlyArray<
  readonly [piLevel: string, effort: ModelReasoningEffort]
> = [
  ["off", NO_THINKING_EFFORT],
  ["low", LOW_REASONING_EFFORT],
  ["medium", MEDIUM_REASONING_EFFORT],
  ["high", HIGH_REASONING_EFFORT],
  ["xhigh", XHIGH_REASONING_EFFORT],
  ["max", MAX_REASONING_EFFORT],
];

const LOCAL_ENGINE_LABELS: Readonly<Record<string, string>> = {
  llamacpp: "llama.cpp",
  lmstudio: "LM Studio",
  ollama: "Ollama",
};

const LOCAL_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  "llama.cpp": "llamacpp",
  llamacpp: "llamacpp",
  "lm-studio": "lmstudio",
  lmstudio: "lmstudio",
};

const PROVIDER_FALLBACK_DEFAULTS: Readonly<Record<string, string>> = {
  anthropic: "claude-opus-4-8",
  openai: "gpt-6.1-sol",
  "openai-codex": "gpt-6.1-sol",
  "amazon-bedrock": "us.anthropic.claude-opus-4-8",
  google: "gemini-2.5-pro",
  "google-gemini-cli": "gemini-2.5-pro",
  "google-vertex": "gemini-3-pro-preview",
  openrouter: "openai/gpt-5.1-codex",
  "vercel-ai-gateway": "anthropic/claude-opus-4.8",
  xai: "grok-4-fast-non-reasoning",
  mistral: "devstral-medium-latest",
};

const DATED_SNAPSHOT_SUFFIX = /-\d{8}$/;

export interface PiCatalogModel {
  id: string;
  input: string[];
  name: string;
  provider: string;
  reasoning: boolean;
  supportedThinkingLevels: readonly string[];
  localOnly?: boolean;
  parameterCount?: string;
  modelInfo?: AvailableModel["modelInfo"];
}

interface BuildPiAvailableModelsArgs {
  models: readonly PiCatalogModel[];
  scopedModelIds?: readonly string[];
  preferredDefaultId?: string;
}

interface BuildPiAvailableModelsResult {
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
}

export function toCanonicalPiModelId(
  provider: string,
  modelId: string,
): string {
  return `${provider}/${modelId}`;
}

function normalizeLocalProvider(provider: string): string | null {
  if (!isLocalProviderId(provider)) return null;
  const lowered = provider
    .trim()
    .toLowerCase()
    .replace(/^custom:/u, "");
  return LOCAL_PROVIDER_ALIASES[lowered] ?? lowered;
}

function isPrimaryCatalogAlias(modelId: string): boolean {
  return modelId.endsWith("-latest") || !DATED_SNAPSHOT_SUFFIX.test(modelId);
}

function computeReasoningEfforts(
  model: PiCatalogModel,
): ModelReasoningEffort[] {
  // Local GGUF/Ollama models have uneven reasoning_effort template support;
  // Ollama treats "none" as think=false, so reasoning Ollama models also get Medium (#4111).
  if (isLocalProviderId(model.provider)) {
    return model.provider === "ollama" && model.reasoning
      ? [NO_THINKING_EFFORT, MEDIUM_REASONING_EFFORT]
      : [NO_THINKING_EFFORT];
  }
  const supported = new Set(model.supportedThinkingLevels);
  const mapped: ModelReasoningEffort[] = [];
  for (const [level, effort] of THINKING_EFFORT_ORDER) {
    if (supported.has(level)) {
      mapped.push(effort);
    }
  }
  return mapped.length > 0 ? mapped : [NO_THINKING_EFFORT];
}

function pickDefaultReasoningEffort(
  provider: string,
  efforts: readonly ModelReasoningEffort[],
): ModelReasoningEffort["reasoningEffort"] {
  // Uncensored exposes no Medium and defaults to High (web/lib/uncensored-models.ts).
  const preferred = provider === "uncensored" ? "high" : "medium";
  return (
    efforts.find((entry) => entry.reasoningEffort === preferred)
      ?.reasoningEffort ??
    efforts.find((entry) => entry.reasoningEffort !== "none")
      ?.reasoningEffort ??
    efforts[0]?.reasoningEffort ??
    "none"
  );
}

function formatModelDescription(model: PiCatalogModel): string {
  if (model.provider === "cloudroom") {
    return model.id === "cloudroom-agent"
      ? "A mix of frontier models"
      : "Cloudroom Inference";
  }
  if (model.provider === "uncensored") {
    if (model.id.startsWith("e2ee-")) {
      return "Private TEE enclave (private ZDR)";
    }
    return model.input.includes("image")
      ? "Uncensored coding & reasoning (vision)"
      : "Uncensored coding & reasoning";
  }
  if (model.localOnly || isLocalProviderId(model.provider)) {
    const engineLabel = LOCAL_ENGINE_LABELS[model.provider] ?? model.provider;
    return `Local model via ${engineLabel}`;
  }

  const traits = [model.reasoning ? "reasoning" : "non-reasoning"];
  if (model.input.includes("image")) {
    traits.push("multimodal");
  }
  const providerTitle =
    model.provider.length > 0
      ? `${model.provider[0]!.toUpperCase()}${model.provider.slice(1)}`
      : model.provider;
  return `${providerTitle} ${traits.join(", ")} model via Pi`;
}

function toAvailableModel(model: PiCatalogModel): AvailableModel {
  const canonicalId = toCanonicalPiModelId(model.provider, model.id);
  const supportedReasoningEfforts = computeReasoningEfforts(model);
  const entry: AvailableModel = {
    id: canonicalId,
    model: canonicalId,
    displayName: model.name,
    description: formatModelDescription(model),
    supportedReasoningEfforts,
    defaultReasoningEffort: pickDefaultReasoningEffort(
      model.provider,
      supportedReasoningEfforts,
    ),
    isDefault: false,
  };
  const hideRoute =
    model.provider === "uncensored" ||
    (model.provider === "cloudroom" &&
      process.env.ROOM_PI_DISABLE_LOCAL_MODELS === "1");
  if (!hideRoute) {
    entry.routeProviderId = model.provider;
  }
  if (model.localOnly || isLocalProviderId(model.provider)) {
    entry.localOnly = true;
  }
  if (model.parameterCount) {
    entry.parameterCount = model.parameterCount;
  }
  if (model.modelInfo) {
    entry.modelInfo = model.modelInfo;
  }
  return entry;
}

function selectScopedModels(
  allModels: readonly PiCatalogModel[],
  scopedIds: ReadonlySet<string>,
): PiCatalogModel[] {
  const byCanonical = new Map<string, PiCatalogModel>();
  for (const model of allModels) {
    const key = toCanonicalPiModelId(model.provider, model.id);
    if (!byCanonical.has(key)) {
      byCanonical.set(key, model);
    }
  }
  const ordered: PiCatalogModel[] = [];
  for (const id of scopedIds) {
    const found = byCanonical.get(id);
    if (found) ordered.push(found);
  }
  return ordered;
}

function collectCanonicalLocalModelKeys(
  models: readonly PiCatalogModel[],
): Set<string> {
  const keys = new Set<string>();
  for (const model of models) {
    const normalized = normalizeLocalProvider(model.provider);
    if (
      normalized !== null &&
      model.provider.trim().toLowerCase() === normalized
    ) {
      keys.add(`${normalized}/${model.id.toLowerCase()}`);
    }
  }
  return keys;
}

function selectDefaultModelId(
  models: readonly AvailableModel[],
  preferredDefaultId: string | undefined,
): string | undefined {
  if (
    preferredDefaultId &&
    models.some((model) => model.id === preferredDefaultId)
  ) {
    return preferredDefaultId;
  }
  for (const model of models) {
    const slash = model.id.indexOf("/");
    const provider = slash === -1 ? model.id : model.id.slice(0, slash);
    const providerDefault = PROVIDER_FALLBACK_DEFAULTS[provider];
    if (
      providerDefault &&
      model.id === toCanonicalPiModelId(provider, providerDefault)
    ) {
      return model.id;
    }
  }
  return models[0]?.id;
}

export function buildPiAvailableModels(
  args: BuildPiAvailableModelsArgs,
): BuildPiAvailableModelsResult {
  const scopedSet =
    args.scopedModelIds && args.scopedModelIds.length > 0
      ? new Set(args.scopedModelIds)
      : null;

  const candidates = scopedSet
    ? selectScopedModels(args.models, scopedSet)
    : args.models;

  // Omit duplicate native local aliases (e.g. llama.cpp / lm-studio) when Cloudroom's
  // canonical injected provider (llamacpp / lmstudio) already carries the same model.
  const canonicalLocalKeys = scopedSet
    ? null
    : collectCanonicalLocalModelKeys(candidates);

  const primaryModels: AvailableModel[] = [];
  const selectedOnlyModels: AvailableModel[] = [];

  for (const candidate of candidates) {
    if (canonicalLocalKeys !== null) {
      const normalized = normalizeLocalProvider(candidate.provider);
      const isShadowedAlias =
        normalized !== null &&
        candidate.provider.trim().toLowerCase() !== normalized &&
        canonicalLocalKeys.has(`${normalized}/${candidate.id.toLowerCase()}`);
      if (isShadowedAlias) continue;
    }

    const built = toAvailableModel(candidate);
    if (isPrimaryCatalogAlias(candidate.id) || scopedSet?.has(built.id)) {
      primaryModels.push(built);
    } else {
      selectedOnlyModels.push(built);
    }
  }

  const chosenDefaultId = selectDefaultModelId(
    primaryModels,
    args.preferredDefaultId,
  );
  const models =
    chosenDefaultId === undefined
      ? primaryModels
      : primaryModels.map((entry) =>
          entry.id === chosenDefaultId ? { ...entry, isDefault: true } : entry,
        );

  return { models, selectedOnlyModels };
}
