import { useCallback, useMemo } from "react";
import type {
  ExperimentalProviderModelPickerProps,
  ExperimentalProviderModelPickerValue,
} from "@cloudroom/plugin-sdk";
import type { ServiceTier } from "@cloudroom/domain";
import { ModelReasoningPicker } from "@/components/pickers/ModelReasoningPicker";
import { resolveModelReasoningLevel } from "@/hooks/thread-creation-options/model-catalog-selection";
import {
  formatModelLabel,
  useThreadCreationOptions,
} from "@/hooks/useThreadCreationOptions";
import { resolvePluginExecutionRouting } from "./plugin-execution-routing";

function selectionKey(value: ExperimentalProviderModelPickerValue): string {
  return [
    value.providerId,
    value.model,
    value.reasoningLevel,
    value.serviceTier ?? "",
  ].join("\0");
}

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
  const resolvedRouting = useMemo(
    () => resolvePluginExecutionRouting(routing),
    [routing],
  );
  const controlledKey = `${resolvedRouting.key}\0${selectionKey(value)}`;
  const controller = useThreadCreationOptions({
    cloud,
    scope: "component-local",
    initialProviderId: value.providerId,
    initialModel: value.model,
    initialReasoningLevel: value.reasoningLevel,
    initialServiceTier: value.serviceTier,
    resetKey: controlledKey,
    resolveProviderRouting: () => resolvedRouting.query,
  });

  // Never disguise an unoffered/retired model as the catalog default; keep showing it until the user picks another.
  const matchedInCatalog =
    controller.selectedModel === value.model ||
    controller.selectedModel.endsWith(`/${value.model}`) ||
    controller.selectedModel === `${value.model}[1m]`;
  const displayedModel =
    !value.model || matchedInCatalog ? controller.selectedModel : value.model;

  const emit = useCallback(
    (next: ExperimentalProviderModelPickerValue) => {
      if (disabled) return;
      if (selectionKey(next) !== selectionKey(value)) {
        onChange(next);
      }
    },
    [disabled, onChange, value],
  );

  const handleModelChange = useCallback(
    (model: string) => {
      if (disabled || !controller.modelCatalogIsVerified) return;
      const nextModel = controller.catalogModels.find(
        (entry) => entry.model === model,
      );
      const reasoningLevel = resolveModelReasoningLevel(
        nextModel,
        value.reasoningLevel ?? controller.reasoningLevel,
      );
      const supportsUltraFast =
        controller.supportsServiceTier &&
        nextModel?.serviceTiers?.includes("ultrafast") === true;
      const serviceTier = !controller.supportsServiceTier
        ? undefined
        : controller.serviceTier === "ultrafast" && !supportsUltraFast
          ? "default"
          : controller.serviceTier;
      emit({
        providerId: controller.selectedProviderId,
        model,
        reasoningLevel,
        ...(serviceTier === undefined ? {} : { serviceTier }),
      });
    },
    [controller, disabled, emit, value.reasoningLevel],
  );
  const handleReasoningChange = useCallback(
    (
      reasoningLevel: ExperimentalProviderModelPickerValue["reasoningLevel"],
    ) => {
      if (disabled || !controller.modelCatalogIsVerified) return;
      emit({
        providerId: controller.selectedProviderId,
        model: displayedModel,
        reasoningLevel,
        ...(controller.serviceTier === undefined
          ? {}
          : { serviceTier: controller.serviceTier }),
      });
    },
    [controller, disabled, displayedModel, emit],
  );
  const handleServiceTierChange = useCallback(
    (serviceTier: ServiceTier) => {
      if (
        disabled ||
        !controller.modelCatalogIsVerified ||
        !controller.supportsServiceTier
      ) {
        return;
      }
      emit({
        providerId: controller.selectedProviderId,
        model: displayedModel,
        reasoningLevel: controller.reasoningLevel,
        serviceTier,
      });
    },
    [controller, disabled, displayedModel, emit],
  );
  const handleProviderPreviewResolved = useCallback(
    (selection: {
      providerId: string;
      model: string;
      reasoningLevel: ExperimentalProviderModelPickerValue["reasoningLevel"];
      supportsServiceTier: boolean;
    }) => {
      emit({
        providerId: selection.providerId,
        model: selection.model,
        reasoningLevel: selection.reasoningLevel,
        ...(selection.supportsServiceTier && value.serviceTier !== undefined
          ? { serviceTier: value.serviceTier }
          : {}),
      });
    },
    [emit, value.serviceTier],
  );

  return (
    <ModelReasoningPicker
      providerOptions={controller.providerOptions}
      providerRouting={controller.executionOptionsRouting}
      selectedProviderId={controller.selectedProviderId}
      onSelectedProviderChange={allowProviderChange ? () => {} : undefined}
      onProviderPreviewResolved={
        allowProviderChange ? handleProviderPreviewResolved : undefined
      }
      requireVerifiedProviderPreview={allowProviderChange}
      hasMultipleProviders={controller.hasMultipleProviders}
      modelValue={displayedModel}
      modelOptions={controller.modelOptions}
      moreModelOptions={controller.moreModelOptions}
      modelIsLoading={controller.isLoadingModels}
      modelLoadFailed={controller.modelLoadFailed}
      modelLoadError={controller.modelLoadError}
      onModelChange={handleModelChange}
      formatModelLabel={formatModelLabel}
      reasoningValue={controller.reasoningLevel}
      reasoningOptions={controller.reasoningOptions}
      onReasoningChange={handleReasoningChange}
      serviceTier={controller.serviceTier}
      onServiceTierChange={handleServiceTierChange}
      showServiceTiers={controller.supportsServiceTier}
      showUltraFast={controller.supportsUltraFast}
      serviceTierSupportByProvider={controller.serviceTierSupportByProvider}
      commandShortcutsEnabled={false}
      extraChoice={allowProviderChange ? extraChoice : undefined}
      align={align}
      disabled={disabled}
      className={className}
    />
  );
}
