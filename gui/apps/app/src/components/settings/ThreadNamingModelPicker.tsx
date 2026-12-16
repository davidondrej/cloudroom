import { useState } from "react";
import { SettingsWithControl } from "@/components/ui/settings-section";
import {
  useSystemConfig,
  useSystemExecutionOptions,
} from "@/hooks/queries/system-queries";
import {
  SettingsDropdown,
  type SettingsDropdownOption,
} from "./settings-dropdown";

interface ThreadNamingModelPickerProps {
  harnessDescription: string;
  /** Saved `harness/model` value. */
  value: string | null;
  /** Model used when nothing is saved. */
  defaultValue: string | null;
  scope?: string;
  defaultLabel?: string;
  onChange: (value: string | null) => void;
}

export function ThreadNamingModelPicker(props: ThreadNamingModelPickerProps) {
  const [pickedHarness, setPickedHarness] = useState<string | null>(null);
  const current = props.value ?? props.defaultValue;
  const savedHarness = current?.split("/")[0] ?? null;
  const harness = pickedHarness ?? savedHarness;
  const options = useSystemExecutionOptions(
    harness ? { providerId: harness } : {},
  ).data;
  const services = useSystemConfig().data?.aiServices.services ?? [];

  const harnessOptions: SettingsDropdownOption<string>[] = services
    .filter((service) => service.kinds.includes("inference"))
    .map((service) => ({
      value: service.id,
      label:
        options?.providers.find((provider) => provider.id === service.id)
          ?.displayName ?? service.displayName,
    }));
  const modelOptions: SettingsDropdownOption<string>[] = (
    options?.models ?? []
  ).map((model) => ({
    value: `${harness}/${model.id}`,
    label: model.displayName,
  }));
  const labelOf = (
    list: readonly SettingsDropdownOption<string>[],
    value: string | null,
  ) => list.find((option) => option.value === value)?.label ?? value ?? "None";
  const modelLabel = pickedHarness
    ? "Choose a model"
    : props.value === null
      ? `Default (${props.defaultLabel ?? labelOf(modelOptions, current)})`
      : labelOf(modelOptions, current);
  const scope = props.scope ?? "Thread naming";

  const selectHarness = (next: string) => {
    setPickedHarness(next === savedHarness ? null : next);
  };
  const selectModel = (next: string) => {
    setPickedHarness(null);
    props.onChange(next);
  };

  return (
    <>
      <SettingsWithControl
        label="Harness"
        description={props.harnessDescription}
      >
        <SettingsDropdown
          label={`${scope} harness`}
          mobileTitle={`${scope} harness`}
          options={harnessOptions}
          selected={harness}
          triggerLabel={labelOf(harnessOptions, harness)}
          onSelect={selectHarness}
        />
      </SettingsWithControl>
      {harness ? (
        <SettingsWithControl label="Model">
          <SettingsDropdown
            label={`${scope} model`}
            mobileTitle={`${scope} model`}
            options={modelOptions}
            selected={pickedHarness ? null : current}
            triggerLabel={modelLabel}
            onSelect={selectModel}
          />
        </SettingsWithControl>
      ) : null}
    </>
  );
}
