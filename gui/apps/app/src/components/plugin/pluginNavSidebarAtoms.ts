import { createSyncedPreferenceAtom } from "@/lib/settings/synced";

const PANEL_ORDER_PREF_KEY = "sidebar.pluginPanelOrder";
const VISIBLE_PANELS_PREF_KEY = "sidebar.visiblePluginPanels";

export const pluginNavPanelOrderAtom =
  createSyncedPreferenceAtom(PANEL_ORDER_PREF_KEY);

export const pluginNavVisiblePanelKeysAtom = createSyncedPreferenceAtom(
  VISIBLE_PANELS_PREF_KEY,
);
