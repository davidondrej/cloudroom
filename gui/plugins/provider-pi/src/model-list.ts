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

const NONE_REASONING_EFFORT: ModelReasoningEffort = {
  reasoningEffort: "none",
  description: "No extended thinking",
};

export interface PiCatalogModel {
  id: string;
  input: string[];
  name: string;
  provider: string;
  reasoning: boolean;
  supportedThinkingLevels: readonly string[];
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

const DATE_SUFFIX_PATTERN = /-\d{8}$/;

function isModelAlias(id: string): boolean {
  if (id.endsWith("-latest")) return true;
  return !DATE_SUFFIX_PATTERN.test(id);
}

function buildPiAvailableModel(model: PiCatalogModel): AvailableModel {
  const canonicalId = toCanonicalPiModelId(model.provider, model.id);
  const supportedReasoningEfforts = getPiReasoningEfforts(model);
  // Uncensored's models have no Medium, and its catalog starts them all on High (web/lib/uncensored-models.ts).
  const preferredEffort = model.provider === "uncensored" ? "high" : "medium";
  const defaultReasoningEffort =
    supportedReasoningEfforts.find(
      ({ reasoningEffort }) => reasoningEffort === preferredEffort,
    )?.reasoningEffort ??
    supportedReasoningEfforts.find(
      ({ reasoningEffort }) => reasoningEffort !== "none",
    )?.reasoningEffort ??
    supportedReasoningEfforts[0]?.reasoningEffort ??
    "none";
  const hideRouteProvider =
    model.provider === "uncensored" || model.provider === "cloudroom";
  return {
    id: canonicalId,
    model: canonicalId,
    displayName: model.name,
    ...(hideRouteProvider ? {} : { routeProviderId: model.provider }),
    description: describePiModel(model),
    supportedReasoningEfforts,
    defaultReasoningEffort,
    isDefault: false,
    ...(isLocalProviderId(model.provider) ? { localOnly: true } : {}),
    ...(model.parameterCount ? { parameterCount: model.parameterCount } : {}),
    ...(model.modelInfo ? { modelInfo: model.modelInfo } : {}),
  };
}

function canonicalLocalProvider(provider: string): string | null {
  if (!isLocalProviderId(provider)) return null;
  const normalized = provider.trim().toLowerCase().replace(/^custom:/u, "");
  if (normalized === "llama.cpp" || normalized === "llamacpp") return "llamacpp";
  if (normalized === "lm-studio" || normalized === "lmstudio") return "lmstudio";
  return normalized;
}

export function buildPiAvailableModels(
  args: BuildPiAvailableModelsArgs,
): BuildPiAvailableModelsResult {
  const scopedModelIds = args.scopedModelIds;
  const scopedIds =
    scopedModelIds && scopedModelIds.length > 0
      ? new Set(scopedModelIds)
      : undefined;
  const sourceModels = scopedIds
    ? [...scopedIds].flatMap((id) => {
        const match = args.models.find(
          (model) => toCanonicalPiModelId(model.provider, model.id) === id,
        );
        return match ? [match] : [];
      })
    : args.models;

  // Pi's native "llama.cpp" / "lm-studio" providers can list the same local models as
  // Cloudroom's injected "llamacpp" / "lmstudio" providers (which carry clean starter names).
  // Omit duplicate alias entries from the catalog so they never appear twice in the picker
  // (ModelReasoningPicker promotes all localOnly models from selectedOnlyModels too).
  const canonicalLocalKeys = new Set<string>();
  for (const model of sourceModels) {
    const canonical = canonicalLocalProvider(model.provider);
    if (canonical && model.provider.trim().toLowerCase() === canonical) {
      canonicalLocalKeys.add(`${canonical}/${model.id.toLowerCase()}`);
    }
  }

  const models: AvailableModel[] = [];
  const selectedOnlyModels: AvailableModel[] = [];
  for (const model of sourceModels) {
    const canonical = canonicalLocalProvider(model.provider);
    const isDuplicateLocalAlias =
      !scopedIds &&
      canonical !== null &&
      model.provider.trim().toLowerCase() !== canonical &&
      canonicalLocalKeys.has(`${canonical}/${model.id.toLowerCase()}`);
    if (isDuplicateLocalAlias) continue;
    const built = buildPiAvailableModel(model);
    if (isModelAlias(model.id) || scopedIds?.has(built.id)) {
      models.push(built);
    } else {
      selectedOnlyModels.push(built);
    }
  }

  const defaultId =
    (args.preferredDefaultId &&
    models.some((model) => model.id === args.preferredDefaultId)
      ? args.preferredDefaultId
      : undefined) ?? resolveDefaultPiModelId(models);
  return {
    models: models.map((model) =>
      model.id === defaultId ? { ...model, isDefault: true } : model,
    ),
    selectedOnlyModels,
  };
}

export function toCanonicalPiModelId(
  provider: string,
  modelId: string,
): string {
  return `${provider}/${modelId}`;
}

function getPiReasoningEfforts(model: PiCatalogModel): ModelReasoningEffort[] {
  // Local GGUF/Ollama models have inconsistent Jinja templates for reasoning_effort;
  // omit effort overrides so Cloudroom never sends an unsupported default like "medium".
  // Ollama turns "none" into think=false, so its reasoning models also get Medium: the model's own default (#4111).
  if (isLocalProviderId(model.provider)) {
    return model.provider === "ollama" && model.reasoning
      ? [NONE_REASONING_EFFORT, MEDIUM_REASONING_EFFORT]
      : [NONE_REASONING_EFFORT];
  }
  const supportedLevels = new Set(model.supportedThinkingLevels);
  const efforts: ModelReasoningEffort[] = [];
  if (supportedLevels.has("off")) efforts.push(NONE_REASONING_EFFORT);
  if (supportedLevels.has("low")) efforts.push(LOW_REASONING_EFFORT);
  if (supportedLevels.has("medium")) efforts.push(MEDIUM_REASONING_EFFORT);
  if (supportedLevels.has("high")) efforts.push(HIGH_REASONING_EFFORT);
  if (supportedLevels.has("xhigh")) efforts.push(XHIGH_REASONING_EFFORT);
  if (supportedLevels.has("max")) efforts.push(MAX_REASONING_EFFORT);
  return efforts.length > 0 ? efforts : [NONE_REASONING_EFFORT];
}

function describePiModel(model: PiCatalogModel): string {
  // Cloudroom Agent and Uncensored run on this bridge but aren't "via Pi" to the user.
  if (model.provider === "cloudroom") return "A mix of frontier models";
  if (model.provider === "uncensored") {
    if (model.id.startsWith("e2ee-")) return "Private TEE enclave (private ZDR)";
    return model.input.includes("image")
      ? "Uncensored coding & reasoning (vision)"
      : "Uncensored coding & reasoning";
  }
  if (isLocalProviderId(model.provider)) {
    const label =
      model.provider === "llamacpp"
        ? "llama.cpp"
        : model.provider === "lmstudio"
          ? "LM Studio"
          : model.provider === "ollama"
            ? "Ollama"
            : model.provider;
    return `Local model via ${label}`;
  }
  const capabilities: string[] = [];
  capabilities.push(model.reasoning ? "reasoning" : "non-reasoning");
  if (model.input.includes("image")) {
    capabilities.push("multimodal");
  }

  const provider =
    model.provider.length > 0
      ? model.provider[0].toUpperCase() + model.provider.slice(1)
      : model.provider;
  return `${provider} ${capabilities.join(", ")} model via Pi`;
}

const PI_DEFAULT_MODEL_PER_PROVIDER: Partial<Record<string, string>> = {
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

function resolvePiDefaultModelId(providerId: string): string | undefined {
  return PI_DEFAULT_MODEL_PER_PROVIDER[providerId];
}

function resolveDefaultPiModelId(models: AvailableModel[]): string | undefined {
  for (const model of models) {
    const provider = model.id.split("/")[0];
    const defaultId = resolvePiDefaultModelId(provider);
    if (defaultId && model.id === toCanonicalPiModelId(provider, defaultId)) {
      return model.id;
    }
  }
  return models[0]?.id;
}
