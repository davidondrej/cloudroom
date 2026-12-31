import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  CLOUDROOM_AGENT_ID,
  CLOUDROOM_DEFAULT_MODEL,
  cloudroomModelLabel,
  splitCloudroomModels,
} from "@/components/thread/timeline/plan-limit-agents";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useLockedModels } from "@/hooks/queries/cloudroom-queries";
import {
  useSystemConfig,
  useSystemExecutionOptions,
} from "@/hooks/queries/system-queries";

export function NeverStopSettingsSection() {
  const settings = useSystemConfig().data?.generalSettings;
  const updateSettings = useUpdateGeneralSettings();
  const catalog = useSystemExecutionOptions({
    providerId: CLOUDROOM_AGENT_ID,
  });

  const enabled = settings?.neverStopEnabled ?? false;
  const model = settings?.neverStopModel ?? CLOUDROOM_DEFAULT_MODEL;
  const autoReturn = settings?.neverStopAutoReturn ?? true;
  const disabled = !settings || updateSettings.isPending;

  const lockedModels = useLockedModels();
  const models = (catalog.data?.models ?? []).filter((entry) => !lockedModels.includes(entry.model));
  const { fast: fastModels, frontier: frontierModels } =
    splitCloudroomModels(models);
  const currentEntry = models.find((m) => m.model === model);
  const currentLabel = cloudroomModelLabel(model, currentEntry?.displayName);

  return (
    <SettingsSection
      title="Never Stop"
      description="Automatically bridge threads onto Cloudroom Agent when a subscription plan limit hits, then return once the limit resets."
    >
      <SettingsWithControl
        label="Auto-continue on plan limits"
        description="Hand off stopped turns to Cloudroom Agent without stopping your workflow."
      >
        <Switch
          checked={enabled}
          disabled={disabled}
          onCheckedChange={(checked) =>
            settings &&
            updateSettings.mutate({ ...settings, neverStopEnabled: checked })
          }
          aria-label="Auto-continue on plan limits"
        />
      </SettingsWithControl>

      <SettingsWithControl
        label="Fallback model"
        description="Cloudroom Agent model used for Never Stop handoffs."
      >
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || models.length === 0}
              className="gap-1.5"
            >
              <span>{currentLabel}</span>
              <Icon name="ChevronDown" className="size-3.5" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel className="font-normal text-subtle-foreground">
              Cloudroom Agent · Fast &amp; low credit
            </DropdownMenuLabel>
            {fastModels.map((entry) => (
              <DropdownMenuItem
                key={entry.model}
                className="justify-between gap-2"
                onSelect={() =>
                  settings &&
                  updateSettings.mutate({
                    ...settings,
                    neverStopModel: entry.model,
                  })
                }
              >
                <span className="truncate">
                  {cloudroomModelLabel(entry.model, entry.displayName)}
                </span>
                <span className="flex items-center gap-1.5 text-subtle-foreground">
                  {entry.model === CLOUDROOM_DEFAULT_MODEL ? "Default" : null}
                  {entry.model === model ? (
                    <Icon name="Check" className="size-3.5" aria-hidden />
                  ) : null}
                </span>
              </DropdownMenuItem>
            ))}
            {frontierModels.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="font-normal text-subtle-foreground">
                  API-rate models · uses more credits
                </DropdownMenuLabel>
                {frontierModels.map((entry) => (
                  <DropdownMenuItem
                    key={entry.model}
                    className="justify-between gap-2"
                    onSelect={() =>
                      settings &&
                      updateSettings.mutate({
                        ...settings,
                        neverStopModel: entry.model,
                      })
                    }
                  >
                    <span className="truncate">
                      {cloudroomModelLabel(entry.model, entry.displayName)}
                    </span>
                    {entry.model === model ? (
                      <Icon name="Check" className="size-3.5" aria-hidden />
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingsWithControl>

      <SettingsWithControl
        label="Auto-return when limit resets"
        description="Switch bridged threads back to their original agent on the next turn after reset."
      >
        <Switch
          checked={autoReturn}
          disabled={disabled}
          onCheckedChange={(checked) =>
            settings &&
            updateSettings.mutate({
              ...settings,
              neverStopAutoReturn: checked,
            })
          }
          aria-label="Auto-return when limit resets"
        />
      </SettingsWithControl>

      <SettingsWithControl
        label="Answer failed first messages"
        description="If your first message to an agent fails, DeepSeek answers it through Cloudroom, using Cloud Credits. Never for models on your own computer."
      >
        <Switch
          checked={settings?.firstMessageFallback ?? true}
          disabled={disabled}
          onCheckedChange={(checked) =>
            settings &&
            updateSettings.mutate({ ...settings, firstMessageFallback: checked })
          }
          aria-label="Answer failed first messages"
        />
      </SettingsWithControl>
    </SettingsSection>
  );
}
