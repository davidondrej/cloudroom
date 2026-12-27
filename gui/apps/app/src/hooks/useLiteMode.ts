import { useSystemConfig } from "@/hooks/queries/system-queries";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

/** Lite mode in this computer's own window. Phones and browsers keep their animations (docs/scopes/lite-mode.md). */
export function useLiteMode(): boolean {
  const { data } = useSystemConfig();
  return (
    data?.generalSettings.liteMode === true && getRoomDesktopInfo() !== null
  );
}

/** The same outside React: App sets the attribute that the styles use too. */
export const isLiteWindow = (): boolean =>
  document.documentElement.hasAttribute("data-lite");
