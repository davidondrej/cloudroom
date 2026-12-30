import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAtom, type WritableAtom } from "jotai";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import {
  DEFAULT_PROMPT_SUGGESTION_PROMPT,
  DEFAULT_THREAD_NAMING_RULES,
  THREAD_PURPOSE_CLAUDE_MODEL,
} from "@cloudroom/domain";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import {
  useSystemConfig,
  useSystemExecutionOptions,
} from "@/hooks/queries/system-queries";
import { threadPurposeShowInSidebarAtom } from "@/components/thread/ThreadPurposeHoverCard";
import {
  projectNudgeEnabledAtom,
  projectNudgeConfidenceAtom,
} from "@/components/promptbox/ProjectNudge";
import { reviewOffersEnabledAtom } from "@/components/promptbox/ReviewOffer";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount, useSetDeepapi } from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/net/sdk";
import { createSyncedPreferenceAtom } from "@/lib/settings/synced";
import {
  SETTINGS_DROPDOWN_CONTENT_CLASS,
  SETTINGS_DROPDOWN_TRIGGER_CLASS,
  SettingsDropdown,
} from "./settings-dropdown";
import { ThreadNamingModelPicker } from "./ThreadNamingModelPicker";

const threadNamingModelAtom = createSyncedPreferenceAtom("threadNaming.model");
const threadNamingRulesAtom = createSyncedPreferenceAtom("threadNaming.rules");
const renameSensitivityAtom = createSyncedPreferenceAtom(
  "threadNaming.renameSensitivity",
);
const threadPurposeEnabledAtom = createSyncedPreferenceAtom(
  "threadPurpose.enabled",
);
const threadPurposeModelAtom = createSyncedPreferenceAtom("threadPurpose.model");
const threadPurposeEffortAtom = createSyncedPreferenceAtom(
  "threadPurpose.reasoningEffort",
);
const PURPOSE_EFFORT_OPTIONS = [
  { value: "none", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
] as const;
// The switch saves the default sensitivity; 1 means off.
const RENAME_SENSITIVITY_ON = 3;
const RENAME_SENSITIVITY_OFF = 1;

export function ThreadNamingSettingsSection() {
  const [model, setModel] = useAtom(threadNamingModelAtom);
  const [renameSensitivity, setRenameSensitivity] = useAtom(
    renameSensitivityAtom,
  );

  return (
    <SettingsSection
      title="Thread naming"
      description="Names new threads after your first message. Edit the naming rules in Prompts → Feature prompts."
    >
      <div className="space-y-4">
        <SettingsWithControl
          label="Model"
          description="Falls back to your other harness if it fails."
        >
          <AiModelDropdown
            ariaLabel="Thread naming model"
            value={model}
            onChange={setModel}
          />
        </SettingsWithControl>
        <SettingsWithControl
          label="Rename vague titles"
          description="After the first reply, gives a vague title a clearer name once. To check the title, the app sends your first message and the first reply to Cloudroom. We don't keep them. Titles you set are never changed."
        >
          <Switch
            aria-label="Rename vague titles"
            checked={renameSensitivity > RENAME_SENSITIVITY_OFF}
            onCheckedChange={(on) =>
              setRenameSensitivity(
                on ? RENAME_SENSITIVITY_ON : RENAME_SENSITIVITY_OFF,
              )
            }
          />
        </SettingsWithControl>
      </div>
    </SettingsSection>
  );
}

const KNOWN_HELPER_MODELS: Readonly<
  Record<string, readonly { id: string; displayName: string }[]>
> = {
  "claude-code": [
    { id: "claude-sonnet-5-6", displayName: "Sonnet 5.6" },
    { id: "claude-haiku-5-5", displayName: "Haiku 5.5" },
  ],
  codex: [{ id: "gpt-6-luna", displayName: "GPT-6 Luna" }],
  "acp-antigravity": [
    { id: "gemini-helium-low", displayName: "Gemini Helium (Low)" },
  ],
};

function knownModelLabel(harness: string | undefined, modelId: string | undefined): string | null {
  if (!harness || !modelId) return null;
  return (
    KNOWN_HELPER_MODELS[harness]?.find((model) => model.id === modelId)
      ?.displayName ?? null
  );
}

interface AiModelDropdownProps {
  ariaLabel: string;
  /** Resolved `harness/model` when value is null; defaults to system inference model. */
  automaticModel?: string | null;
  /** Shown inside `Automatic (...)` when automaticModel is null. */
  automaticFallbackLabel?: string;
  includeKnownHelperModels?: boolean;
  /** Saved `harness/model` value; null is Automatic. */
  value: string | null;
  onChange: (value: string | null) => void;
}

/** One dropdown: Automatic, then each inference harness's models. */
function AiModelDropdown(props: AiModelDropdownProps) {
  const config = useSystemConfig().data?.aiServices;
  const resolvedAutomatic =
    props.automaticModel !== undefined
      ? props.automaticModel
      : (config?.inference ?? null);
  const current = props.value ?? resolvedAutomatic;
  const [harness, modelId] = current?.split("/") ?? [];
  const currentModels =
    useSystemExecutionOptions({
      enabled: harness !== undefined,
      ...(harness ? { providerId: harness } : {}),
    }).data?.models ?? [];
  const currentLabel =
    currentModels.find((model) => model.id === modelId)?.displayName ??
    knownModelLabel(harness, modelId) ??
    modelId ??
    props.automaticFallbackLabel ??
    null;
  const services = (config?.services ?? []).filter((service) =>
    service.kinds.includes("inference"),
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={cn(SETTINGS_DROPDOWN_TRIGGER_CLASS, "sm:w-56")}
          aria-label={props.ariaLabel}
        >
          <span className="min-w-0 truncate">
            {props.value === null
              ? currentLabel
                ? `Automatic (${currentLabel})`
                : "Automatic"
              : (currentLabel ?? "None")}
          </span>
          <Icon name="ChevronDown" className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={cn(
          SETTINGS_DROPDOWN_CONTENT_CLASS,
          "max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto",
        )}
        mobileTitle={props.ariaLabel}
      >
        <ModelItem
          label="Automatic (recommended)"
          selected={props.value === null}
          onSelect={() => props.onChange(null)}
        />
        {services.map((service) => (
          <HarnessModels
            key={service.id}
            harness={service.id}
            fallbackLabel={service.displayName}
            includeKnownHelperModels={props.includeKnownHelperModels}
            value={props.value}
            onChange={props.onChange}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface HarnessModelsProps {
  harness: string;
  fallbackLabel: string;
  includeKnownHelperModels?: boolean;
  value: string | null;
  onChange: (value: string) => void;
}

function HarnessModels(props: HarnessModelsProps) {
  const options = useSystemExecutionOptions({
    providerId: props.harness,
  }).data;
  const discovered = options?.models ?? [];
  if (discovered.length === 0) return null;
  const extras = props.includeKnownHelperModels
    ? (KNOWN_HELPER_MODELS[props.harness] ?? []).filter(
        (known) => !discovered.some((model) => model.id === known.id),
      )
    : [];
  const models = [...extras, ...discovered];
  const label =
    options?.providers.find((provider) => provider.id === props.harness)
      ?.displayName ?? props.fallbackLabel;

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {models.map((model) => {
        const value = `${props.harness}/${model.id}`;
        return (
          <ModelItem
            key={value}
            label={model.displayName}
            selected={props.value === value}
            onSelect={() => props.onChange(value)}
          />
        );
      })}
    </>
  );
}

interface ModelItemProps {
  label: string;
  selected: boolean;
  onSelect: () => void;
}

function ModelItem(props: ModelItemProps) {
  return (
    <DropdownMenuItem onSelect={props.onSelect}>
      <span className="min-w-0 truncate">{props.label}</span>
      <Icon
        name="Check"
        className={cn(
          "ml-auto",
          !props.selected && "opacity-0",
          COARSE_POINTER_ICON_SIZE_CLASS,
        )}
      />
    </DropdownMenuItem>
  );
}

export function ProjectNudgeSettingsSection() {
  const [enabled, setEnabled] = useAtom(projectNudgeEnabledAtom);
  const [confidence, setConfidence] = useAtom(projectNudgeConfidenceAtom);
  const [draft, setDraft] = useState(String(confidence));
  useEffect(() => setDraft(String(confidence)), [confidence]);
  const saveConfidence = () => {
    const next = Math.round(Number(draft));
    if (next >= 1 && next <= 99) setConfidence(next);
    else setDraft(String(confidence));
  };
  const plan = useCloudroomAccount().data?.plan ?? null;
  const on = enabled ?? (plan !== null && plan !== "free");

  return (
    <SettingsSection
      title="Wrong-project hint"
      description="While you type a new thread's prompt, suggests the right project when it looks like it belongs in another one. Press Enter to switch, or Esc to hide it."
    >
      <div className="space-y-4">
        <SettingsWithControl
          label="Wrong-project hint"
          description="On by default for paid plans. Under 1 Cloud Credit per prompt: Pro's credits cover about 70,000 prompts."
        >
          <Switch
            aria-label="Wrong-project hint"
            checked={on}
            onCheckedChange={setEnabled}
          />
        </SettingsWithControl>
        {on ? (
          <SettingsWithControl
            label="Confidence"
            description="Shows the hint only when Jev is at least this sure, in percent. Lower shows it more often, but it is wrong more often too. Default 60."
          >
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={99}
              step={1}
              aria-label="Wrong-project hint confidence"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={saveConfidence}
              onKeyDown={(event) => {
                if (event.key === "Enter") saveConfidence();
              }}
              className="h-7 w-20 text-xs"
            />
          </SettingsWithControl>
        ) : null}
      </div>
    </SettingsSection>
  );
}

const smartSearchAtom = createSyncedPreferenceAtom("search.smart");

export function SmartSearchSettingsSection() {
  const [enabled, setEnabled] = useAtom(smartSearchAtom);
  const plan = useCloudroomAccount().data?.plan ?? null;
  const paid = plan !== null && plan !== "free";

  return (
    <SettingsSection
      title="Smart search"
      description="Cmd+K asks Jev which thread you're looking for. It sends what you type and a short card for each open thread (title, project, one-line summary) to Cloudroom. Off keeps search on this Mac."
    >
      <SettingsWithControl
        label="Smart search"
        description={paid ? "On by default for paid plans. About 2 Cloud Credits per search." : "Paid plans only."}
      >
        <Switch
          aria-label="Smart search"
          checked={paid && enabled !== false}
          disabled={!paid}
          onCheckedChange={setEnabled}
        />
      </SettingsWithControl>
    </SettingsSection>
  );
}

/** Whether DeepAPI is paid from the account's Cloud Credits (ADR 20261115-235507). The website keeps the switch, so it
 *  is the same on every computer. Hidden while signed out, before the website offers it, or when this computer uses its
 *  own DeepAPI setup. */
export function DeepapiSettingsSection() {
  const account = useCloudroomAccount().data;
  const save = useSetDeepapi();
  const { ask, popup } = useConfirm();
  if (!account?.deepapi) return null;
  const { enabled, capPercent } = account.deepapi;
  // The website's rule (DAILY_CAP_MIN_PLAN in web/lib/deepapi.ts): Free counts as 25,000 credits.
  const plan = account.planUsage && Math.max(account.planUsage.creditsLimit, 25_000);
  const caps = [...new Set([10, 25, 50, capPercent || 10])].sort((a, b) => a - b).map((percent) => ({
    value: String(percent),
    label: plan
      ? `${Math.floor((plan * percent) / 100).toLocaleString("en-US")} credits (${percent}%)`
      : `${percent}% of your plan`,
  }));
  const replace = async () => {
    const sure = await ask({
      title: "Replace your DeepAPI key?",
      description: "Cloud threads already running can't use DeepAPI until they sleep and wake. Your other computers get the new key within 30 minutes.",
      confirmLabel: "Replace key",
    });
    if (sure) save.mutate({ replace: true }, { onSuccess: () => appToast.success("DeepAPI key replaced") });
  };
  return (
    <SettingsSection
      title="DeepAPI"
      description="Your agents search the web, research, and scrape pages with DeepAPI. No DeepAPI account needed."
    >
      <div className="space-y-4">
        <SettingsWithControl
          label="Pay with Cloud Credits"
          description="Turn off to block DeepAPI spending across all your threads and clear your DeepAPI answers."
        >
          <Switch
            aria-label="Pay with Cloud Credits"
            checked={enabled}
            disabled={save.isPending}
            onCheckedChange={(next) => save.mutate({ enabled: next })}
          />
        </SettingsWithControl>
        {enabled && capPercent !== undefined && (
          <SettingsWithControl
            label="Daily limit"
            description="DeepAPI stops for the day once it uses this much of your plan's monthly credits. Starts again at midnight UTC."
          >
            <SettingsDropdown
              label="Daily limit"
              options={[...caps, { value: "0", label: "No limit" }]}
              selected={String(capPercent)}
              disabled={save.isPending}
              onSelect={(next) => save.mutate({ capPercent: Number(next) })}
            />
          </SettingsWithControl>
        )}
        {enabled && (
          <SettingsWithControl
            label="DeepAPI key"
            description="Leaked? Get a new one. The old one stops working right away."
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="Replace DeepAPI key"
              disabled={save.isPending}
              onClick={() => void replace()}
            >
              Replace
            </Button>
          </SettingsWithControl>
        )}
        {popup}
      </div>
    </SettingsSection>
  );
}

const promptSuggestionsEnabledAtom = createSyncedPreferenceAtom(
  "promptSuggestions.enabled",
);
const promptSuggestionsModelAtom = createSyncedPreferenceAtom(
  "promptSuggestions.model",
);

export function PromptSuggestionsSetting() {
  const [enabled, setEnabled] = useAtom(promptSuggestionsEnabledAtom);
  const [model, setModel] = useAtom(promptSuggestionsModelAtom);
  const defaultModelQuery = useQuery({
    queryKey: ["cloudroom", "prompt-suggestion-model"],
    queryFn: ({ signal }) => sdk.cloudroom.promptSuggestionModel(signal),
    enabled,
    staleTime: 60_000,
  });

  return (
    <>
      <SettingsWithControl
        label="Prompt suggestions"
        description="After each reply, shows your likely next prompt in faint grey. Tab puts it in the box. Runs at low effort, only for the thread you have open."
      >
        <Switch
          aria-label="Prompt suggestions"
          checked={enabled}
          onCheckedChange={setEnabled}
        />
      </SettingsWithControl>
      {enabled ? (
        <SettingsWithControl
          label="Prompt suggestion model"
          description="Automatic uses Sonnet 5.6 on Claude Ultra ($200), Haiku 5.5 on other Claude plans, GPT-6 Luna on Codex, or Gemini Helium on Antigravity."
        >
          <AiModelDropdown
            ariaLabel="Prompt suggestion model"
            automaticModel={defaultModelQuery.data?.model ?? null}
            automaticFallbackLabel={
              defaultModelQuery.isSuccess ? "Off" : undefined
            }
            includeKnownHelperModels
            value={model}
            onChange={setModel}
          />
        </SettingsWithControl>
      ) : null}
    </>
  );
}

const skillSuggestionsEnabledAtom = createSyncedPreferenceAtom(
  "skillSuggestions.enabled",
);

export function SkillSuggestionsSetting() {
  const [enabled, setEnabled] = useAtom(skillSuggestionsEnabledAtom);
  return (
    <SettingsWithControl
      label="Skill suggestions"
      description="When a thread finishes a job you keep asking for by hand, a card offers to save it as a skill. Checks at most once a day with the smallest model (Haiku 5.5 or GPT-6 Luna) at low effort, and shows at most one card a week."
    >
      <Switch
        aria-label="Skill suggestions"
        checked={enabled}
        onCheckedChange={setEnabled}
      />
    </SettingsWithControl>
  );
}

export function ReviewOffersSetting() {
  const [enabled, setEnabled] = useAtom(reviewOffersEnabledAtom);
  return (
    <SettingsWithControl
      label="Review buttons"
      description="When an agent changed a fair amount of code, buttons above the chat box let another model review it. If you ignore them, they show less often."
    >
      <Switch
        aria-label="Review buttons"
        checked={enabled}
        onCheckedChange={setEnabled}
      />
    </SettingsWithControl>
  );
}

const promptSuggestionsPromptAtom = createSyncedPreferenceAtom(
  "promptSuggestions.prompt",
);

interface FeaturePromptProps {
  ariaLabel: string;
  className: string;
  defaultValue: string;
  description: string;
  label: string;
  preference: WritableAtom<string, [string], void>;
}

/** One editable prompt with a Save button; an empty box restores the default. */
function FeaturePrompt(props: FeaturePromptProps) {
  const [value, setValue] = useAtom(props.preference);
  const [draft, setDraft] = useState(value);
  const dirty = draft !== value;

  useEffect(() => setDraft(value), [value]);

  const save = () => {
    const next = draft.trim() || props.defaultValue;
    setDraft(next);
    if (next !== value) setValue(next);
  };

  return (
    <SettingsWithControl
      label={props.label}
      description={props.description}
      controlPlacement="below"
    >
      <Textarea
        aria-label={props.ariaLabel}
        className={props.className}
        maxLength={4_000}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="mt-2 flex h-8 justify-end">
        {dirty ? (
          <Button variant="outline" size="sm" onClick={save}>
            Save
          </Button>
        ) : (
          <span className="flex items-center gap-1.5 px-1 text-sm text-success">
            <Icon name="Check" className="size-3.5" />
            Saved
          </span>
        )}
      </div>
    </SettingsWithControl>
  );
}

/** Settings → Prompts → Feature prompts: the editable prompts behind built-in features. */
export function FeaturePromptsSettingsSection() {
  return (
    <SettingsSection
      title="Feature prompts"
      description="The prompts behind Cloudroom's built-in features. Edit them to fit how you work."
    >
      <div className="space-y-4">
        <FeaturePrompt
          label="Thread naming"
          description="How new thread titles should look. Cloudroom also sees your other thread names, so new names stand out. Clear the box to restore the default."
          ariaLabel="Thread naming rules"
          className="min-h-[190px] text-sm"
          defaultValue={DEFAULT_THREAD_NAMING_RULES}
          preference={threadNamingRulesAtom}
        />
        <FeaturePrompt
          label="Prompt suggestions"
          description="How Cloudroom guesses your next message. Suggestions stay at 12 words or less. Clear the box to restore the default."
          ariaLabel="Prompt suggestions prompt"
          className="min-h-[420px] text-sm"
          defaultValue={DEFAULT_PROMPT_SUGGESTION_PROMPT}
          preference={promptSuggestionsPromptAtom}
        />
      </div>
    </SettingsSection>
  );
}

export function ThreadPurposeSettingsSection() {
  const [enabled, setEnabled] = useAtom(threadPurposeEnabledAtom);
  const [model, setModel] = useAtom(threadPurposeModelAtom);
  const [effort, setEffort] = useAtom(threadPurposeEffortAtom);
  const [showInSidebar, setShowInSidebar] = useAtom(
    threadPurposeShowInSidebarAtom,
  );

  return (
    <SettingsSection
      title="Thread purpose"
      description="Hover a thread's title to see what it is for and how far along it is. Updated after every reply. Off when neither Claude Code nor Codex is signed in."
    >
      <div className="space-y-4">
        <SettingsWithControl
          label="Thread purpose"
          description="When a thread starts and after each reply, sends its title, first and latest messages (including ones from other agents), the previous note, the agent's recent replies, and its Git status to your Claude Code or Codex login for a small model call. A harness or model picked below gets them instead."
        >
          <Switch
            aria-label="Thread purpose"
            checked={enabled}
            onCheckedChange={setEnabled}
          />
        </SettingsWithControl>
        {enabled ? (
          <>
            <SettingsWithControl
              label="Show in sidebar"
              description="Preview the purpose when you hover a sidebar thread for 1.5s. Hovering the open thread's title always works."
            >
              <Switch
                aria-label="Show thread purpose in sidebar"
                checked={showInSidebar}
                onCheckedChange={setShowInSidebar}
              />
            </SettingsWithControl>
            <ThreadNamingModelPicker
              harnessDescription="Default: Haiku 5.5 on Claude Code, or GPT-6 Luna on Codex without Claude."
              scope="Thread purpose"
              value={model}
              defaultValue={THREAD_PURPOSE_CLAUDE_MODEL}
              defaultLabel="Haiku 5.5, or GPT-6 Luna"
              onChange={setModel}
            />
            <SettingsWithControl label="Reasoning effort">
              <SettingsDropdown
                label="Thread purpose reasoning effort"
                mobileTitle="Thread purpose reasoning effort"
                options={PURPOSE_EFFORT_OPTIONS}
                selected={effort}
                triggerLabel={
                  PURPOSE_EFFORT_OPTIONS.find((option) => option.value === effort)
                    ?.label ?? effort
                }
                onSelect={setEffort}
              />
            </SettingsWithControl>
          </>
        ) : null}
      </div>
    </SettingsSection>
  );
}
