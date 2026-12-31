import { useCallback, useMemo } from "react";
import type { ServiceTier } from "@cloudroom/domain";
import type {
  ExperimentalProviderModelPickerProps,
  ExperimentalProviderModelPickerValue,
} from "@cloudroom/plugin-sdk";
import { ModelReasoningPicker } from "@/components/pickers/ModelReasoningPicker";
import { resolveModelReasoningLevel } from "@/hooks/thread-creation-options/model-catalog-selection";
import {
  formatModelLabel,
  useThreadCreationOptions,
} from "@/hooks/useThreadCreationOptions";
import { resolvePluginExecutionRouting } from "./plugin-execution-routing";

function serializePickerSelection(
  selection: ExperimentalProviderModelPickerValue,
): string {
  return [
    selection.providerId,
    selection.model,
    selection.reasoningLevel,
    selection.serviceTier ?? "",
  ].join("\0");
}

function isModelPresentInCatalog(
  requestedModel: string,
  catalogSelectedModel: string,
): boolean {
  if (!requestedModel) return true;
  return (
    catalogSelectedModel === requestedModel ||
    catalogSelectedModel.endsWith(`/${requestedModel}`) ||
    catalogSelectedModel === `${requestedModel}[1m]`
  );
}

function resolveTierForModel(args: {
  supportsServiceTier: boolean;
  currentTier: ServiceTier | undefined;
  modelServiceTiers: readonly ServiceTier[] | undefined;
}): ServiceTier | undefined {
  if (!args.supportsServiceTier) return undefined;
  const allowsUltraFast =
    args.modelServiceTiers?.includes("ultrafast") === true;
  if (args.currentTier === "ultrafast" && !allowsUltraFast) {
    return "default";
  }
  return args.currentTier;
}

const NOOP_PROVIDER_CHANGE = (): void => {};

export function PluginProviderModelPicker({
  value,
  onChange,
  routing,
  cloud,
  allowProviderChange = true,
  extraChoice,
  align = "start",
  disabled,
  className,
}: ExperimentalProviderModelPickerProps) {
  const executionRouting = useMemo(
    () => resolvePluginExecutionRouting(routing),
    [routing],
  );
  const resetKey = `${executionRouting.key}\0${serializePickerSelection(value)}`;

  const state = useThreadCreationOptions({
    cloud,
    scope: "component-local",
    initialProviderId: value.providerId,
    initialModel: value.model,
    initialReasoningLevel: value.reasoningLevel,
    initialServiceTier: value.serviceTier,
    resetKey,
    resolveProviderRouting: () => executionRouting.query,
  });

  // Preserve retired or unoffered models in the label rather than silently displaying the catalog default.
  const activeModel = isModelPresentInCatalog(value.model, state.selectedModel)
    ? state.selectedModel
    : value.model;

  const commitSelection = useCallback(
    (candidate: ExperimentalProviderModelPickerValue) => {
      if (disabled) return;
      if (
        serializePickerSelection(candidate) === serializePickerSelection(value)
      ) {
        return;
      }
      onChange(candidate);
    },
    [disabled, onChange, value],
  );

  const onModelSelect = useCallback(
    (nextModelId: string) => {
      if (disabled || !state.modelCatalogIsVerified) return;
      const catalogEntry = state.catalogModels.find(
        (candidate) => candidate.model === nextModelId,
      );
      const nextReasoning = resolveModelReasoningLevel(
        catalogEntry,
        value.reasoningLevel ?? state.reasoningLevel,
        state.selectedProviderInfo,
      );
      const nextTier = resolveTierForModel({
        supportsServiceTier: state.supportsServiceTier,
        currentTier: state.serviceTier,
        modelServiceTiers: catalogEntry?.serviceTiers,
      });
      commitSelection({
        providerId: state.selectedProviderId,
        model: nextModelId,
        reasoningLevel: nextReasoning,
        ...(nextTier !== undefined ? { serviceTier: nextTier } : {}),
      });
    },
    [commitSelection, disabled, state, value.reasoningLevel],
  );

  const onReasoningSelect = useCallback(
    (nextReasoning: ExperimentalProviderModelPickerValue["reasoningLevel"]) => {
      if (disabled || !state.modelCatalogIsVerified) return;
      commitSelection({
        providerId: state.selectedProviderId,
        model: activeModel,
        reasoningLevel: nextReasoning,
        ...(state.serviceTier !== undefined
          ? { serviceTier: state.serviceTier }
          : {}),
      });
    },
    [activeModel, commitSelection, disabled, state],
  );

  const onTierSelect = useCallback(
    (nextTier: ServiceTier) => {
      if (
        disabled ||
        !state.modelCatalogIsVerified ||
        !state.supportsServiceTier
      ) {
        return;
      }
      commitSelection({
        providerId: state.selectedProviderId,
        model: activeModel,
        reasoningLevel: state.reasoningLevel,
        serviceTier: nextTier,
      });
    },
    [activeModel, commitSelection, disabled, state],
  );

  const onProviderPreviewReady = useCallback(
    (preview: {
      providerId: string;
      model: string;
      reasoningLevel: ExperimentalProviderModelPickerValue["reasoningLevel"];
      supportsServiceTier: boolean;
    }) => {
      commitSelection({
        providerId: preview.providerId,
        model: preview.model,
        reasoningLevel: preview.reasoningLevel,
        ...(preview.supportsServiceTier && value.serviceTier !== undefined
          ? { serviceTier: value.serviceTier }
          : {}),
      });
    },
    [commitSelection, value.serviceTier],
  );

  return (
    <ModelReasoningPicker
      providerOptions={state.providerOptions}
      providerRouting={state.executionOptionsRouting}
      selectedProviderId={state.selectedProviderId}
      onSelectedProviderChange={
        allowProviderChange ? NOOP_PROVIDER_CHANGE : undefined
      }
      onProviderPreviewResolved={
        allowProviderChange ? onProviderPreviewReady : undefined
      }
      requireVerifiedProviderPreview={allowProviderChange}
      hasMultipleProviders={state.hasMultipleProviders}
      modelValue={activeModel}
      modelOptions={state.modelOptions}
      moreModelOptions={state.moreModelOptions}
      modelIsLoading={state.isLoadingModels}
      modelLoadFailed={state.modelLoadFailed}
      modelLoadError={state.modelLoadError}
      onModelChange={onModelSelect}
      formatModelLabel={formatModelLabel}
      reasoningValue={state.reasoningLevel}
      reasoningOptions={state.reasoningOptions}
      onReasoningChange={onReasoningSelect}
      serviceTier={state.serviceTier}
      onServiceTierChange={onTierSelect}
      showServiceTiers={state.supportsServiceTier}
      showUltraFast={state.supportsUltraFast}
      serviceTierSupportByProvider={state.serviceTierSupportByProvider}
      commandShortcutsEnabled={false}
      extraChoice={allowProviderChange ? extraChoice : undefined}
      align={align}
      disabled={disabled}
      className={className}
    />
  );
}
