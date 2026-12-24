// What the permission picker shows while a prompt or a running turn is in plan mode.
import {
  promptInputHasCommandMention,
  type PromptTextMention,
  type ThreadTimelineActivePromptMode,
} from "@cloudroom/domain";

interface PromptModeInput {
  value: string;
  mentionRanges: readonly PromptTextMention[];
  /** The provider's own words for plan mode. Without them it has no plan mode to show. */
  planModeCopy: string | undefined;
}

const planModeDisplay = (planModeCopy: string) => ({
  label: "Plan Mode",
  compactLabel: "Plan",
  description: planModeCopy,
});

/** Only the slash command counts: a `$plan` skill is not plan mode. */
export const isPlanModePrompt = ({
  mentionRanges,
  planModeCopy,
  value,
}: PromptModeInput): boolean =>
  planModeCopy !== undefined &&
  promptInputHasCommandMention(
    [{ type: "text", text: value, mentions: [...mentionRanges] }],
    {
      trigger: "/",
      name: "plan",
    },
  );

export const permissionDisplayForPromptMode = (args: PromptModeInput) =>
  args.planModeCopy !== undefined && isPlanModePrompt(args)
    ? planModeDisplay(args.planModeCopy)
    : undefined;

export const permissionDisplayForActivePromptMode = (
  activePromptMode: ThreadTimelineActivePromptMode | null | undefined,
  planModeCopy: string | undefined,
) =>
  activePromptMode?.mode === "plan" && planModeCopy !== undefined
    ? planModeDisplay(planModeCopy)
    : undefined;

export const shouldDisablePermissionPickerForActivePromptMode = (
  activePromptMode: ThreadTimelineActivePromptMode | null | undefined,
): boolean => activePromptMode?.mode === "plan";
