import { useCallback, useState } from "react";
import { atom, useAtom, useSetAtom } from "jotai";
import { useQuery } from "@tanstack/react-query";
import { pluginNavVisiblePanelKeysAtom } from "@/components/plugin/pluginNavSidebarAtoms";
import { getPluginNavPanelKey } from "@/components/plugin/pluginNavSidebarOrder";
import { appToast } from "@/components/ui/app-toast";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import { useStoringAccount } from "@/hooks/queries/cloudroom-queries";
import { setPluginEnabled, useLoadedPlugins } from "@/hooks/queries/plugin-settings-queries";
import { appQueryClient } from "@/lib/app-query-client";
import { getLocalStorage } from "@/lib/browser-storage";
import type { PluginNavPanelChrome } from "@/lib/plugin-nav-panel-chrome";
import { sdk } from "@/lib/sdk";

/** The Sites & files plugin's sidebar row, for while the plugin is off or still loading. Same as in gui/plugins/sites/app.tsx. */
export const SITES_ROW: PluginNavPanelChrome = { pluginId: "sites", id: "sites", path: "sites", title: "Sites & files", icon: "Globe" };
export const SITES_ROW_KEY = getPluginNavPanelKey(SITES_ROW);
const CHECK_EVERY_MS = 86_400_000;
const RECHECK_AFTER_MS = 60_000;
/** The last check on this computer, so a restart neither asks again nor makes the row appear late. */
const SAVED_KEY = "cloudroom.sites.has";
type Saved = { account: string; at: number; has: boolean };
const readSaved = (): Saved | null => {
  try { return JSON.parse(getLocalStorage()?.getItem(SAVED_KEY) ?? "null") as Saved | null; } catch { return null; }
};
/** Set from the click until the plugin's own row has loaded. "page": open its page then. */
const turningOnAtom = atom<null | "row" | "page">(null);

/**
 * Sites & files is a plugin that stays off until the user turns it on (docs/scopes/hosting-offering.md#sites--files).
 * Once the account has a site or a stored file, the app offers it: unticked in the sidebar's More menu and Customize
 * list, and once as a card (SitesCard.tsx). It asks the website once a day, only while the plugin is off, and only for
 * accounts that can publish or store.
 */
export function useSitesOffer() {
  const plugins = useLoadedPlugins();
  const account = useStoringAccount();
  const [saved] = useState(readSaved);
  const mine = saved !== null && saved.account === account?.id ? saved : null;
  const asks = Boolean(account) && plugins?.some((plugin) => plugin.id === SITES_ROW.pluginId && !plugin.enabled) === true;
  const { data, dataUpdatedAt, refetch } = useQuery({
    queryKey: ["cloudroom-has-sites", account?.id],
    enabled: asks,
    staleTime: CHECK_EVERY_MS,
    retry: false,
    initialData: mine?.has,
    initialDataUpdatedAt: mine?.at,
    queryFn: async ({ client, queryKey }) => {
      const asked = await Promise.all([
        account!.hosts ? sdk.cloudroom.hosting({ action: "list" }) as Promise<{ sites: unknown[] }> : null,
        sdk.cloudroom.storage({ action: "storage-usage" }) as Promise<{ files: number }>,
      ]).catch(() => null);
      // A failed check keeps the last answer until the next one. An error would ask again whenever a chat loads.
      if (!asked) return client.getQueryData<boolean>(queryKey) ?? false;
      const has = Boolean(asked[0]?.sites.length) || asked[1].files > 0;
      getLocalStorage()?.setItem(SAVED_KEY, JSON.stringify({ account: account!.id, at: Date.now(), has } satisfies Saved));
      return has;
    },
  });
  const [turningOn, setTurningOn] = useAtom(turningOnAtom);
  const setVisibleKeys = useSetAtom(pluginNavVisiblePanelKeysAtom);
  /** Something may have been published or stored since the last check. */
  const check = useCallback(() => {
    if (asks && Date.now() - dataUpdatedAt > RECHECK_AFTER_MS) void refetch();
  }, [asks, dataUpdatedAt, refetch]);
  const turnOn = useCallback(async (then: "row" | "page") => {
    setTurningOn(then);
    // Whoever hid the row before turning the plugin off wants it back now.
    setVisibleKeys((keys) => (keys === null || keys.includes(SITES_ROW_KEY) ? keys : [...keys, SITES_ROW_KEY]));
    try {
      await setPluginEnabled(fetch, SITES_ROW.pluginId, true);
    } catch (error) {
      setTurningOn(null);
      appToast.error(`${SITES_ROW.title} could not be turned on`, { description: error instanceof Error ? error.message : String(error) });
    } finally {
      await invalidatePluginList({ queryClient: appQueryClient });
    }
  }, [setTurningOn, setVisibleKeys]);
  const has = asks && data === true;
  // While the app starts, the last check answers, so the row is there from the first frame.
  const starting = plugins === undefined || account === undefined;
  return { asks, has, listed: has || (starting && saved?.has === true), check, turnOn, turningOn, setTurningOn };
}
