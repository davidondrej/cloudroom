import { useEffect, useRef } from "react";
import {
  isStreamerModeOn,
  isStreamerModeUnsaved,
  setSavedStreamerMode,
  subscribeStreamerMode,
} from "@cloudroom/shared-ui/lib/streamer-mode";
import { useUpdateGeneralSettings } from "./mutations/settings-mutations";
import { useSystemConfig } from "./queries/system-queries";

/**
 * Keeps this device's Streamer mode switch and the saved setting the same. The switch lives in the app's own storage,
 * so the mask is up before the first screen is drawn. The saved setting also hides models that aren't public from
 * model lists, and is the one the CLI and other devices change.
 *
 * A flip made here always wins, so the mask never goes off by itself: the flip is saved, saved again if it changed
 * while a save was on its way, and kept when a save fails (the computer may be unreachable). The saved setting is
 * followed only when nothing here is left to save.
 */
export function useStreamerModeSync(): void {
  const settings = useSystemConfig().data?.generalSettings;
  const { mutate } = useUpdateGeneralSettings({ showErrorToast: false });
  const saving = useRef(false);

  useEffect(() => {
    if (!settings) return;
    const save = () => {
      if (saving.current || !isStreamerModeUnsaved()) return;
      const on = isStreamerModeOn();
      saving.current = true;
      mutate(
        { ...settings, streamerMode: on },
        {
          // After a flip made meanwhile, the settings that come back differ from the switch, and this runs again.
          onSuccess: () => isStreamerModeOn() === on && setSavedStreamerMode(on),
          onSettled: () => {
            saving.current = false;
          },
        },
      );
    };
    if (!isStreamerModeUnsaved() && isStreamerModeOn() !== settings.streamerMode) setSavedStreamerMode(settings.streamerMode);
    save();
    // Only this window's own flips: another window saves its own, so two never save over each other.
    return subscribeStreamerMode(save, false);
  }, [settings, mutate]);
}
