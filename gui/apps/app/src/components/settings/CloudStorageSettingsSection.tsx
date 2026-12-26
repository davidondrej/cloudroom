import { useRef, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { WHITE_BUTTON_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import { useStoringAccount } from "@/hooks/queries/cloudroom-queries";
import { clearAutoSaveOffers } from "@/lib/autosave-uploads";
import { inNativeApp } from "@/lib/native-app";

export function CloudStorageSettingsSection({
  enabled,
  disabled,
  error,
  onChange,
}: {
  enabled: boolean;
  disabled: boolean;
  error: string | null;
  onChange: (next: boolean) => void;
}) {
  const account = useStoringAccount();
  const [confirming, setConfirming] = useState(false);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  if (inNativeApp() || (!account && !enabled)) {
    return null;
  }

  return (
    <SettingsSection title="Cloud storage">
      <SettingsWithControl
        label="Auto-save uploads"
        description="Keeps every file you attach in a chat. Find them in Sites & files."
      >
        <Popover
          open={confirming && !enabled}
          onOpenChange={(open) => setConfirming(open && !enabled)}
        >
          <PopoverTrigger asChild>
            <Switch
              checked={enabled}
              disabled={disabled}
              aria-label="Auto-save uploads"
              onCheckedChange={(next) => {
                if (!next) {
                  setConfirming(false);
                  onChange(false);
                }
              }}
            />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={10}
            mobileTitle="Turn on auto-save?"
            autoFocusRef={confirmButtonRef}
            className="w-80 rounded-xl border-menu-border bg-menu-surface p-4 shadow-menu"
          >
            <p className="text-sm font-medium text-foreground">
              Turn on auto-save?
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              Files you attach stay after their thread is deleted, up to 50 GB
              each. Any thread can use them. Only you can see them.
            </p>
            <div className="mt-3.5 flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                60 credits per GB a month
              </span>
              <Button
                ref={confirmButtonRef}
                type="button"
                size="sm"
                className={cn(
                  "h-8 shrink-0 rounded-lg px-3.5 text-xs font-medium focus-visible:ring-foreground/50",
                  WHITE_BUTTON_CLASS,
                )}
                onClick={() => {
                  setConfirming(false);
                  clearAutoSaveOffers();
                  onChange(true);
                }}
              >
                Turn on
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </SettingsWithControl>
      {error ? (
        <p role="alert" className="text-xs text-destructive-text">
          {error}
        </p>
      ) : null}
    </SettingsSection>
  );
}
