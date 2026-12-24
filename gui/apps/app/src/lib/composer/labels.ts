// Names for the composer's permission, reasoning and speed choices.
import type {
  PermissionMode,
  ProviderInfo,
  ReasoningLevel,
} from "@cloudroom/domain";
import type { IconName } from "@cloudroom/shared-ui/icon";

export const PERMISSION_MODE_OPTIONS: {
  value: PermissionMode;
  label: string;
  description: string;
  iconName: IconName;
  tone?: "warning";
}[] = [
  {
    value: "accept-edits",
    label: "Manual",
    description: "Asks before anything else",
    iconName: "EditFile",
  },
  {
    value: "auto",
    label: "Auto",
    description: "AI reviews, risky stuff asks",
    iconName: "SecurityCheck",
  },
  {
    value: "full",
    label: "Full Access",
    description: "No sandbox, no limits",
    iconName: "Zap",
    tone: "warning",
  },
];

const FALLBACK_REASONING_LABELS: Record<ReasoningLevel, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  ultracode: "Ultracode",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

export type ReasoningLabelSource = Pick<ProviderInfo, "reasoningLevels">;

const labelOf = (options: ProviderInfo["reasoningLevels"], id: string) =>
  options?.find((option) => option.id === id)?.label;

/** The provider's own label wins. A level newer than this app shows its id. */
export const reasoningLevelLabel = (
  level: ReasoningLevel,
  provider: ReasoningLabelSource | undefined,
): string =>
  labelOf(provider?.reasoningLevels, level) ??
  FALLBACK_REASONING_LABELS[level] ??
  level;

export const fastServiceTierLabel = (
  provider: Pick<ProviderInfo, "serviceTiers"> | undefined,
): string => labelOf(provider?.serviceTiers, "fast") ?? "Fast";
