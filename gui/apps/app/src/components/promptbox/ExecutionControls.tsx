import { memo } from "react";
import type { PermissionMode, ReasoningLevel, ServiceTier } from "@cloudroom/domain";
import type { SystemExecutionOptionsModelLoadError } from "@cloudroom/server-contract";
import type { ExecutionOptionsRouting } from "@/hooks/queries/system-queries";
import { formatModelLabel } from "@/hooks/useThreadCreationOptions";
import {
  ModelReasoningPicker,
  type ModelReasoningPickerSelection,
} from "@/components/pickers/ModelReasoningPicker";
import { type PickerOption } from "@/components/pickers/OptionPicker";
import type { ModelPickerOption } from "@/components/pickers/model-picker-option";
import type { ProviderPickerOption } from "@/components/pickers/model-brand-prefix";

interface ExecutionProviderConfig {
  options?: readonly ProviderPickerOption[];
  selectedId?: string;
  onChange?: (value: string) => void;
  hasMultiple?: boolean;
}

interface ExecutionModelConfig {
  active?: { model: string } | null;
  selected: string;
  options: readonly ModelPickerOption[];
  moreOptions: readonly ModelPickerOption[];
  isLoading: boolean;
  loadFailed: boolean;
  loadError?: SystemExecutionOptionsModelLoadError | null;
  onChange: (value: string) => void;
}

interface ExecutionServiceTierConfig {
  value?: ServiceTier;
  onChange: (value: ServiceTier | undefined) => void;
  supported: boolean;
  supportByProvider?: Record<string, boolean>;
  fastLabel?: string;
  /** The selected model also offers Ultra Fast where this thread runs. */
  ultraFast?: boolean;
}

interface ExecutionReasoningConfig {
  value: ReasoningLevel;
  options: readonly PickerOption<ReasoningLevel>[];
  onChange: (value: ReasoningLevel) => void;
}

export interface ExecutionPermissionConfig {
  value?: PermissionMode;
  options: readonly PickerOption<PermissionMode>[];
  onChange: (value: PermissionMode) => void;
  supported: boolean;
  /** Shown instead of the value while the user must still choose a mode. */
  displayOverride?: { label: string; compactLabel?: string; title?: string };
}

export interface ExecutionControlsProps {
  providerRouting?: ExecutionOptionsRouting;
  provider: ExecutionProviderConfig;
  model: ExecutionModelConfig;
  serviceTier?: ExecutionServiceTierConfig;
  reasoning: ExecutionReasoningConfig;
  // An existing thread's picker reports every pick with its provider (ADR 0211).
  onSelectModel?: (selection: ModelReasoningPickerSelection) => void;
  // Switches provider and model in one step; used by /opus and /astra.
  selectModel?: (selection: { providerId: string; model: string }) => void | Promise<void>;
  disabled?: boolean;
  switching?: boolean;
  providerSwitchDisabledReason?: string | undefined;
  modelSwitchDisabledReason?: string | undefined;
  lockModelSelection?: boolean;
  hideLocalOnly?: boolean;
  /** Something sits right next to the effort: drops its hover arrows, and the room they and the longest level keep. */
  hideEffortSteps?: boolean;
}

export const ExecutionControls = memo(function ExecutionControls({
  provider,
  providerRouting,
  model,
  serviceTier,
  reasoning,
  onSelectModel,
  disabled,
  switching,
  providerSwitchDisabledReason,
  modelSwitchDisabledReason,
  lockModelSelection,
  hideLocalOnly,
  hideEffortSteps,
}: ExecutionControlsProps) {
  const handleServiceTierChange = serviceTier?.onChange ?? (() => {});
  const selectedProviderId = provider.selectedId ?? "";

  const canSwitchProviders = Boolean(
    provider.hasMultiple &&
    provider.onChange &&
    provider.options &&
    provider.options.length > 1,
  );
  const showModelPicker =
    model.isLoading ||
    model.loadFailed ||
    model.options.length > 0 ||
    canSwitchProviders ||
    selectedProviderId.length > 0 ||
    onSelectModel !== undefined;

  return (
    <>
      {showModelPicker ? (
        <ModelReasoningPicker
          providerOptions={provider.options ?? []}
          providerRouting={providerRouting}
          selectedProviderId={selectedProviderId}
          onSelectedProviderChange={provider.onChange}
          hasMultipleProviders={provider.hasMultiple ?? false}
          modelValue={model.active?.model ?? model.selected}
          modelOptions={model.options}
          moreModelOptions={model.moreOptions}
          modelIsLoading={model.isLoading}
          modelLoadFailed={model.loadFailed}
          modelLoadError={model.loadError}
          onModelChange={model.onChange}
          formatModelLabel={formatModelLabel}
          reasoningValue={reasoning.value}
          reasoningOptions={reasoning.options}
          onReasoningChange={reasoning.onChange}
          serviceTier={serviceTier?.value}
          onServiceTierChange={handleServiceTierChange}
          showServiceTiers={serviceTier?.supported ?? false}
          showUltraFast={serviceTier?.ultraFast}
          serviceTierSupportByProvider={serviceTier?.supportByProvider}
          fastModeLabel={serviceTier?.fastLabel}
          muted
          disabled={disabled}
          switching={switching}
          providerSwitchDisabledReason={providerSwitchDisabledReason}
          modelSwitchDisabledReason={modelSwitchDisabledReason}
          lockModelSelection={lockModelSelection}
          hideLocalOnly={hideLocalOnly}
          hideEffortSteps={hideEffortSteps}
          onSelectModel={onSelectModel}
        />
      ) : null}
    </>
  );
});
