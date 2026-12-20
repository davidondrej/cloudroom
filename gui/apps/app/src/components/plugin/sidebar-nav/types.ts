import type { ReactNode } from "react";
import type { PluginNavPanelChrome } from "@/lib/plugin-nav-panel-chrome";
import type { PluginNavPanelSlot } from "@/lib/plugin-slots";
import { SITES_ROW } from "@/lib/sites-offer";

export const MORE_MENU_TRIGGER_TEST_ID = "sidebar-navigation-more-trigger";

export interface SidebarNavActivationModifiers {
  metaKey: boolean;
  ctrlKey: boolean;
}

export interface PluginSidebarNavRow {
  kind: "plugin";
  pluginId: string;
  id: string;
  title: string;
  chrome: PluginNavPanelChrome;
  panel: PluginNavPanelSlot | null;
}

export interface BuiltInSidebarNavEntry {
  kind: "built-in";
  pluginId: "__room__";
  id: string;
  title: string;
  icon: ReactNode;
  content: ReactNode;
  disabled?: boolean;
  onActivate: (event: SidebarNavActivationModifiers) => void;
}

export type SidebarNavRow = PluginSidebarNavRow | BuiltInSidebarNavEntry;

/** Placeholder row for the optional Sites & files plugin while it is disabled or loading. */
export const SITES_PLACEHOLDER_ROW: PluginSidebarNavRow = {
  kind: "plugin",
  pluginId: SITES_ROW.pluginId,
  id: SITES_ROW.id,
  title: SITES_ROW.title,
  chrome: SITES_ROW,
  panel: null,
};

export function isPluginNavRow(row: SidebarNavRow): row is PluginSidebarNavRow {
  return row.kind === "plugin";
}
