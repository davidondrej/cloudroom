import type { AvailableModel } from "@cloudroom/domain";
import type { PickerOption } from "./OptionPicker";

export interface ProviderPickerOption extends PickerOption<string> {
  brandPrefix?: string;
  planModeCopy?: string;
  installUrl?: string;
  signInCommand?: string;
  signInHint?: string;
  cloudSignIn?: boolean;
  cloudFallbackModels?: AvailableModel[];
}

export function stripModelBrandPrefix(
  label: string,
  brandPrefix: string | undefined,
): string {
  if (brandPrefix === undefined || brandPrefix.length === 0) {
    return label;
  }
  return label.toLowerCase().startsWith(brandPrefix.toLowerCase())
    ? label.slice(brandPrefix.length).trimStart()
    : label;
}
