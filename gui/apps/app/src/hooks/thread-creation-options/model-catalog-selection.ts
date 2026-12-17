import {
  defaultReasoningLevel,
  reconcileReasoningLevel,
  type AvailableModel,
  type ReasoningLevel,
} from "@cloudroom/domain";
import type { ModelPickerOption } from "@/components/pickers/model-picker-option";
import type { PickerOption } from "@/components/pickers/OptionPicker";
import {
  reasoningLevelLabel,
  type ReasoningLabelSource,
} from "@/lib/reasoning-labels";

interface ResolveModelCatalogSelectionArgs {
  models: readonly AvailableModel[];
  selectedOnlyModels: readonly AvailableModel[];
  selectedModel: string;
  preferredReasoningLevel?: ReasoningLevel;
  provider: ReasoningLabelSource | undefined;
  catalogIsVerified: boolean;
  formatModelLabel: (displayName: string) => string;
}

interface ResolvedModelCatalogSelection {
  selectedModel: string;
  activeModel: AvailableModel | undefined;
  modelOptions: ModelPickerOption[];
  moreModelOptions: ModelPickerOption[];
  reasoningLevel: ReasoningLevel;
  reasoningOptions: PickerOption<ReasoningLevel>[];
  isUnavailableModelRecovery: boolean;
}

export function resolveModelReasoningLevel(
  model: AvailableModel | undefined,
  preferredReasoningLevel: ReasoningLevel,
): ReasoningLevel {
  const supportedReasoningLevels =
    model?.supportedReasoningEfforts.map((effort) => effort.reasoningEffort) ??
    [];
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
    label: formatModelLabel(model.displayName || model.model),
    ...(model.routeProviderId
      ? { routeProviderId: model.routeProviderId }
      : {}),
    ...(model.localOnly ? { localOnly: true } : {}),
    ...(model.parameterCount ? { parameterCount: model.parameterCount } : {}),
    ...(model.modelInfo ? { modelInfo: model.modelInfo } : {}),
  };
}

export function resolveModelCatalogSelection({
  models,
  selectedOnlyModels,
  selectedModel: rawSelectedModel,
  preferredReasoningLevel,
  provider,
  catalogIsVerified,
  formatModelLabel,
}: ResolveModelCatalogSelectionArgs): ResolvedModelCatalogSelection {
  const fullCatalog = [...models, ...selectedOnlyModels];
  const selectedModelSelection = (() => {
    if (!rawSelectedModel) return rawSelectedModel;
    if (fullCatalog.some((model) => model.model === rawSelectedModel)) {
      return rawSelectedModel;
    }
    // The same model by another ID: with its provider's prefix, or at 1M context, the only size Claude Code lists
    // Opus in (claude-opus-5-5 became the default, Opus 5).
    const same = fullCatalog.filter(
      ({ model }) =>
        model.endsWith(`/${rawSelectedModel}`) ||
        model === `${rawSelectedModel}[1m]`,
    );
    return same.length === 1 ? same[0].model : rawSelectedModel;
  })();

  const availableModels = [...models];
  if (
    selectedModelSelection &&
    !availableModels.some((model) => model.model === selectedModelSelection)
  ) {
    const selectedOnlyModel = selectedOnlyModels.find(
      (model) => model.model === selectedModelSelection,
    );
    if (selectedOnlyModel) {
      availableModels.unshift(selectedOnlyModel);
    }
  }

  const selectedModel = (() => {
    if (!catalogIsVerified && selectedModelSelection) {
      return selectedModelSelection;
    }
    if (availableModels.length === 0) {
      return selectedModelSelection;
    }
    if (
      availableModels.some((model) => model.model === selectedModelSelection)
    ) {
      return selectedModelSelection;
    }
    return (
      availableModels.find((model) => model.isDefault)?.model ??
      availableModels[0].model
    );
  })();

  const activeModel =
    availableModels.find((model) => model.model === selectedModel) ??
    availableModels.find((model) => model.isDefault) ??
    availableModels[0];

  const reasoningOptions: PickerOption<ReasoningLevel>[] = [];
  const seenReasoningLevels = new Set<ReasoningLevel>();
  for (const effort of activeModel?.supportedReasoningEfforts ?? []) {
    if (seenReasoningLevels.has(effort.reasoningEffort)) continue;
    seenReasoningLevels.add(effort.reasoningEffort);
    reasoningOptions.push({
      value: effort.reasoningEffort,
      label: reasoningLevelLabel(effort.reasoningEffort, provider),
    });
  }

  const preferredLevel =
    preferredReasoningLevel ?? defaultReasoningLevel(activeModel);
  const reasoningLevel = resolveModelReasoningLevel(
    activeModel,
    preferredLevel,
  );

  return {
    selectedModel,
    activeModel,
    modelOptions: availableModels.map((model) =>
      toModelPickerOption(model, formatModelLabel),
    ),
    moreModelOptions: selectedOnlyModels
      .filter(
        (model) =>
          !availableModels.some((active) => active.model === model.model),
      )
      .map((model) => toModelPickerOption(model, formatModelLabel)),
    reasoningLevel,
    reasoningOptions,
    isUnavailableModelRecovery:
      catalogIsVerified &&
      rawSelectedModel.length > 0 &&
      selectedModel !== rawSelectedModel,
  };
}
