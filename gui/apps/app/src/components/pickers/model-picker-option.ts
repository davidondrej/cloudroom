import type { ModelInfo } from "@cloudroom/domain";
import type { PickerOption } from "./OptionPicker";

export interface ModelPickerOption extends PickerOption<string> {
  routeProviderId?: string;
  localOnly?: boolean;
  parameterCount?: string;
  modelInfo?: ModelInfo;
}
