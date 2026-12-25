import type { ModelInfo } from "@cloudroom/domain";
import type { PickerOption } from "./OptionPicker";

export interface ModelPickerOption extends PickerOption<string> {
  routeProviderId?: string;
  localOnly?: boolean;
  parameterCount?: string;
  modelInfo?: ModelInfo;
}

export function isLocalEngine(providerOrModel: string): boolean {
  return /^(?:custom:)?(?:ollama|lmstudio|lm-studio|llamacpp|llama\.cpp|vllm|mlx|localai|local)(?:[:/]|$)/iu.test(
    providerOrModel,
  );
}

// A local endpoint can proxy a hosted model. Only known engines get the Local badge and priority.
export function isLocalModel(option: ModelPickerOption): boolean {
  return option.localOnly === true && isLocalEngine(option.routeProviderId ?? option.value);
}
