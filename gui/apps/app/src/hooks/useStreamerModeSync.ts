import { useEffect, useRef } from "react";
import {
  isStreamerModeOn,
  isStreamerModeUnsaved,
  markStreamerModeSaved,
  setSavedStreamerMode,
  streamerModeSetting,
  subscribeStreamerMode,
} from "@cloudroom/shared-ui/lib/streamer-mode";
import { useUpdateGeneralSettings } from "./mutations/settings-mutations";
import { useSystemConfig } from "./queries/system-queries";

/**
 * Keeps this device's Streamer mode state and the saved setting the same. The mode lives in the app's own storage,
 * so the mask is up before the first screen is drawn. The saved setting is the one the CLI and other devices change.
 * The server installs the Streamer mode plugin when it is saved as on, and saves it as off when the plugin goes.
 *
 * In "auto" (While recording), this device's live effective state drives the saved boolean while a recording app is
 * open, without letting the server boolean overwrite the local "auto" choice.
 */
export function useStreamerModeSync(): void {
  const settings = useSystemConfig().data?.generalSettings;
  const { mutate } = useUpdateGeneralSettings({ showErrorToast: false });
  const saving = useRef(false);

  useEffect(() => {
    if (!settings) return;
    const sync = () => {
      if (saving.current) return;
      const mode = streamerModeSetting();
      const on = isStreamerModeOn();
      if (mode === "auto") {
        if (settings.streamerMode === on) {
          markStreamerModeSaved();
          return;
        }
      } else if (!isStreamerModeUnsaved()) {
        if (on !== settings.streamerMode) setSavedStreamerMode(settings.streamerMode);
        return;
      }
      saving.current = true;
      mutate(
        { ...settings, streamerMode: on },
        {
          // After a flip made meanwhile, the settings that come back differ from the switch, and this runs again.
          onSuccess: () => {
            if (isStreamerModeOn() === on) markStreamerModeSaved();
          },
          onSettled: () => {
            saving.current = false;
          },
        },
      );
    };
    sync();
    // Only this window's own flips: another window saves its own, so two never save over each other.
    return subscribeStreamerMode(sync, false);
  }, [settings, mutate]);
}
