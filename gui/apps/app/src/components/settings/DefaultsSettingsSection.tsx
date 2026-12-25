import { Switch } from "@cloudroom/shared-ui/switch";
import { useAtom } from "jotai";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  useStartingMachine,
  type StartingMachine,
} from "@/hooks/useStartingMachine";
import { showUltraEffortsAtom } from "@/lib/ultra-efforts";
import { SettingsDropdown } from "./settings-dropdown";

const STARTING_MACHINE_OPTIONS: ReadonlyArray<{
  label: string;
  value: StartingMachine;
}> = [
  { label: "Cloud", value: "cloud" },
  { label: "Local", value: "local" },
  { label: "Last used", value: "last" },
];

export function DefaultsSettingsSection() {
  const [startingMachine, setStartingMachine] = useStartingMachine();
  const settings = useSystemConfig().data?.generalSettings;
  const updateSettings = useUpdateGeneralSettings();
  const [showUltraEfforts, setShowUltraEfforts] = useAtom(showUltraEffortsAtom);
  return (
    <SettingsSection title="Defaults" bodyClassName="space-y-5">
      <SettingsWithControl
        label="Starting machine"
        description="Where new threads start. With Last used, a Local pick sticks to its project for 24 hours, then it's Cloud again."
      >
        <SettingsDropdown
          label="Starting machine"
          options={STARTING_MACHINE_OPTIONS}
          selected={startingMachine}
          onSelect={setStartingMachine}
        />
      </SettingsWithControl>
      <SettingsWithControl
        label="Remove AI co-authors"
        description='Strip agent Co-authored-by lines from commits. Claude Code pull requests end with "Built with Cloudroom". Applies to new sessions.'
      >
        <Switch
          checked={settings?.stripAiCoAuthorsEnabled ?? true}
          disabled={!settings || updateSettings.isPending}
          onCheckedChange={(enabled) => {
            if (settings)
              updateSettings.mutate({
                ...settings,
                stripAiCoAuthorsEnabled: enabled,
              });
          }}
          aria-label="Remove AI co-authors"
        />
      </SettingsWithControl>
      <SettingsWithControl
        label="Cloudroom Inference in local open-source harnesses"
        description="Automatically add Cloudroom models (billed to Cloud Credits) for Local threads on this computer in Pi, opencode, Kilo, Hermes, A0 Lite, omp, and Kimi."
      >
        <Switch
          checked={settings?.cloudroomInferenceEnabled ?? true}
          disabled={!settings || updateSettings.isPending}
          onCheckedChange={(enabled) => {
            if (settings)
              updateSettings.mutate({
                ...settings,
                cloudroomInferenceEnabled: enabled,
              });
          }}
          aria-label="Cloudroom Inference in local open-source harnesses"
        />
      </SettingsWithControl>
      <SettingsWithControl
        label="Show Ultra effort levels"
        description="Adds Claude Ultracode and Codex Ultra to the effort menu. They launch many parallel agents and use a lot of usage."
      >
        <Switch
          checked={showUltraEfforts}
          onCheckedChange={setShowUltraEfforts}
          aria-label="Show Ultra effort levels"
        />
      </SettingsWithControl>
    </SettingsSection>
  );
}
