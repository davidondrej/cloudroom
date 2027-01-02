import {
  ACP_AGENT_MANAGED_REASONING_EFFORT,
  RETIRED_AUTO_MODEL,
  currentModel,
  defaultReasoningLevel,
  reasoningLevelSchema,
  reconcileReasoningLevel,
  type AvailableModel,
  type ReasoningLevel,
} from "@cloudroom/domain";
import { formatModelId, HERMES_MODEL } from "@/cloud/cloud-api";
import type { ModelPickerOption } from "@/components/pickers/model-picker-option";
import type { PickerOption } from "@/components/pickers/OptionPicker";
import {
  reasoningLevelLabel,
  type ReasoningLabelSource,
} from "@/lib/composer/labels";

interface ResolveModelCatalogSelectionArgs {
  models: readonly AvailableModel[];
  selectedOnlyModels: readonly AvailableModel[];
  selectedModel: string;
  preferredReasoningLevel?: ReasoningLevel;
  provider: ReasoningLabelSource | undefined;
  includeUnlisted?: boolean;
  formatModelLabel: (displayName: string) => string;
}

interface ResolvedModelCatalogSelection {
  selectedModel: string;
  activeModel: AvailableModel | undefined;
  modelOptions: ModelPickerOption[];
  moreModelOptions: ModelPickerOption[];
  reasoningLevel: ReasoningLevel;
  reasoningOptions: PickerOption<ReasoningLevel>[];
}

function agentManaged(model: AvailableModel | undefined) {
  const efforts = model?.supportedReasoningEfforts;
  return efforts?.length === 1 &&
    efforts[0]!.description === ACP_AGENT_MANAGED_REASONING_EFFORT.description;
}

export function resolveModelReasoningLevel(
  model: AvailableModel | undefined,
  preferredReasoningLevel: ReasoningLevel,
  provider: ReasoningLabelSource | undefined,
): ReasoningLevel {
  // Match thread-reasoning-policy when ACP couldn't read this model's levels (#712).
  const supportedReasoningLevels = agentManaged(model)
    ? reasoningLevelSchema.options.filter((level) =>
        provider?.reasoningLevels?.some(({ id }) => id === level))
    : model?.supportedReasoningEfforts.map((effort) => effort.reasoningEffort) ?? [];
  return supportedReasoningLevels.length === 0
    ? preferredReasoningLevel
    : reconcileReasoningLevel(
        preferredReasoningLevel,
        supportedReasoningLevels,
      );
}

function toModelPickerOption(
  model: AvailableModel,
  formatModelLabel: (displayName: string) => string,
): ModelPickerOption {
  return {
    value: model.model,
    // Hermes's own name repeats the account and the vendor: "OpenRouter · anthropic/claude-opus-5.6".
    label: model.displayName && model.displayName !== model.model && !HERMES_MODEL.test(model.model)
      ? formatModelLabel(model.displayName)
      : formatModelId(model.model),
    ...(model.routeProviderId
      ? { routeProviderId: model.routeProviderId }
      : {}),
    ...(model.localOnly ? { localOnly: true } : {}),
    ...(model.parameterCount ? { parameterCount: model.parameterCount } : {}),
    ...(model.modelInfo ? { modelInfo: model.modelInfo } : {}),
  };
}

export function resolveModelCatalogSelection({
  models: listed,
  selectedOnlyModels,
  selectedModel: rawSelectedModel,
  preferredReasoningLevel,
  provider,
  includeUnlisted,
  formatModelLabel,
}: ResolveModelCatalogSelectionArgs): ResolvedModelCatalogSelection {
  // A chat saved on Auto shows the model it runs. It keeps its ID, as a new one would switch a Cloud session's agent.
  const models = rawSelectedModel === RETIRED_AUTO_MODEL
    ? listed.map((m) => m.model === currentModel(rawSelectedModel) ? { ...m, model: rawSelectedModel } : m)
    : listed;
  // The catalog describes options. Only a thread with no choice inherits its default.
  const activeModel = rawSelectedModel
    ? models.find((m) => m.model === rawSelectedModel) ??
      selectedOnlyModels.find((m) => m.model === rawSelectedModel)
    : models.find((m) => m.isDefault) ?? models[0];
  const selectedModel = rawSelectedModel || activeModel?.model || "";
  const modelOptions = models.map((m) => toModelPickerOption(m, formatModelLabel));
  if (activeModel && !models.includes(activeModel)) {
    modelOptions.unshift(toModelPickerOption(activeModel, formatModelLabel));
  } else if (includeUnlisted && selectedModel && !activeModel) {
    modelOptions.unshift({ value: selectedModel, label: formatModelId(selectedModel) });
  }

  const levels = activeModel?.supportedReasoningEfforts.map((e) => e.reasoningEffort) ??
    (selectedModel ? reasoningLevelSchema.options.filter((level) =>
      provider?.reasoningLevels?.some(({ id }) => id === level)) : []);
  const reasoningOptions = agentManaged(activeModel) ? [] : [...new Set(levels)].map((value) => ({
    value,
    label: reasoningLevelLabel(value, provider),
  }));

  const preferredLevel =
    preferredReasoningLevel ?? defaultReasoningLevel(activeModel);
  const reasoningLevel = resolveModelReasoningLevel(
    activeModel,
    preferredLevel,
    provider,
  );

  return {
    selectedModel,
    activeModel,
    modelOptions,
    moreModelOptions: selectedOnlyModels
      .filter((model) => !model.model.startsWith("cloudroom/") && !modelOptions.some((option) => option.value === model.model))
      .map((model) => toModelPickerOption(model, formatModelLabel)),
    reasoningLevel,
    reasoningOptions,
  };
}
