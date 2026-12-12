import { Button } from "@cloudroom/shared-ui/button";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { SettingsWithControl } from "@/components/ui/settings-section.js";
import { useLanguage, useT } from "@/hooks/useLanguage";
import type { LanguagePreference } from "@/lib/i18n";

const SETTINGS_DROPDOWN_TRIGGER_CLASS =
  "h-7 w-full justify-between border-border/60 bg-card px-2 text-xs sm:w-36";
const SETTINGS_DROPDOWN_CONTENT_CLASS =
  "min-w-[var(--radix-dropdown-menu-trigger-width)]";

const LANGUAGE_OPTIONS: ReadonlyArray<{
  value: LanguagePreference;
  label: string;
}> = [
  { value: "system", label: "System" },
  { value: "en", label: "English" },
  { value: "ru", label: "Russian" },
];

export function LanguageSetting() {
  const t = useT();
  const { preference, setPreference } = useLanguage();
  const current =
    LANGUAGE_OPTIONS.find((option) => option.value === preference) ??
    LANGUAGE_OPTIONS[0];

  return (
    <SettingsWithControl label={t("Language")}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className={SETTINGS_DROPDOWN_TRIGGER_CLASS}
            aria-label={t("Language")}
          >
            {t(current.label)}
            <Icon
              name="ChevronDown"
              className="size-3.5 text-muted-foreground"
            />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className={SETTINGS_DROPDOWN_CONTENT_CLASS}
        >
          {LANGUAGE_OPTIONS.map((option) => (
            <DropdownMenuItem
              key={option.value}
              onSelect={() => setPreference(option.value)}
            >
              {t(option.label)}
              <Icon
                name="Check"
                className={cn(
                  "ml-auto",
                  preference !== option.value && "opacity-0",
                  COARSE_POINTER_ICON_SIZE_CLASS,
                )}
              />
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsWithControl>
  );
}
