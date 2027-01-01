import { useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@cloudroom/shared-ui/command";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { SETTINGS_DROPDOWN_TRIGGER_CLASS } from "./settings-dropdown";

const COMPUTER = "This computer's";
// The browser's list leaves out UTC.
const ZONES = [...new Set(["UTC", ...Intl.supportedValuesOf("timeZone")])];
const zoneLabel = (zone: string) => zone.replaceAll("_", " ");

export function TimeZoneSettingsSection() {
  const config = useSystemConfig().data;
  const updateSettings = useUpdateGeneralSettings();
  const [open, setOpen] = useState(false);
  const settings = config?.generalSettings;
  const picked = settings?.timeZone ?? null;
  const option = (zone: string | null, label: string) => (
    <CommandItem
      key={label}
      value={label}
      className="text-xs"
      onSelect={() => {
        setOpen(false);
        if (settings && zone !== picked)
          updateSettings.mutate({ ...settings, timeZone: zone });
      }}
    >
      {label}
      <Icon
        name="Check"
        className={cn("ml-auto size-3.5", zone !== picked && "opacity-0")}
      />
    </CommandItem>
  );
  return (
    <SettingsSection title="Time zone">
      <SettingsWithControl
        label="Time zone"
        description="Agents write times in it. Loops on My time move with it."
      >
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className={SETTINGS_DROPDOWN_TRIGGER_CLASS}
              aria-label="Time zone"
              disabled={!settings || updateSettings.isPending}
            >
              <span className="min-w-0 truncate">
                {zoneLabel(config?.timeZone ?? "")}
              </span>
              <Icon
                name="ChevronDown"
                className="size-3.5 text-muted-foreground"
              />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-64 p-0"
            mobileTitle="Time zone"
          >
            <Command label="Search time zones">
              <CommandInput placeholder="Search a city…" className="h-9 text-xs" />
              <CommandList className="max-h-72">
                <CommandEmpty className="px-3 py-4 text-center text-xs text-subtle-foreground">
                  No time zone matches. Try the nearest big city.
                </CommandEmpty>
                {option(null, COMPUTER)}
                {ZONES.map((zone) => option(zone, zoneLabel(zone)))}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      </SettingsWithControl>
    </SettingsSection>
  );
}
