import { useMemo } from "react";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { matchPath, useLocation } from "react-router";
import { useHostDaemon, useLocalHostDaemonAccess } from "@/hooks/useHostDaemon";
import { usePluginSlots, type PluginFileOpenerSlot } from "@/lib/plugin-slots";
import { usePluginList } from "@/hooks/queries/plugin-settings-queries";
import {
  SETTINGS_MACHINE_ROUTE_PATH,
  SETTINGS_PLUGIN_ROUTE_PATH,
  SETTINGS_PROJECT_ROUTE_PATH,
  SETTINGS_SECTION_ROUTE_PATH,
} from "@/lib/route-paths";
import {
  isSettingsSectionId,
  GENERAL_PAGE_PLUGINS,
  pluginHasSettingsTab,
  SETTINGS_NAV_SECTIONS,
  type SettingsNavSection,
  type SettingsSectionId,
} from "./settings-sections";
import {
  buildPluginSettingsEntries,
  type PluginSettingsEntry,
} from "./plugin-settings-entries";

const MAC_ONLY_PLUGIN_SETTINGS = new Set(["keep-awake"]);

export interface SettingsNavState {
  activeSection: SettingsSectionId | null;
  hasUnknownSection: boolean;
  activePluginId: string | null;
  pluginEntries: readonly PluginSettingsEntry[];
  sections: readonly SettingsNavSection[];
}

export function useSettingsNavSections(
  fileOpeners: readonly PluginFileOpenerSlot[],
): readonly SettingsNavSection[] {
  const { hasDaemon } = useHostDaemon();
  const { accessState } = useLocalHostDaemonAccess();
  const isCompactViewport = useIsCompactViewport();

  return useMemo(
    () =>
      SETTINGS_NAV_SECTIONS.filter(
        (section) =>
          // The in-app browser lives on the Mac's screen, not a phone's.
          !(isCompactViewport && section.id === "browser") &&
          (section.id !== "files" ||
          hasDaemon ||
          accessState !== "unavailable" ||
          fileOpeners.length > 0),
      ),
    [accessState, fileOpeners.length, hasDaemon, isCompactViewport],
  );
}

export function useSettingsNavState(): SettingsNavState {
  const location = useLocation();
  const { fileOpeners, settingsSections } = usePluginSlots();
  const sections = useSettingsNavSections(fileOpeners);
  const pluginListQuery = usePluginList({ enabled: true });

  const sectionMatch = matchPath(
    SETTINGS_SECTION_ROUTE_PATH,
    location.pathname,
  );
  const routePluginId =
    matchPath(SETTINGS_PLUGIN_ROUTE_PATH, location.pathname)?.params.pluginId ??
    null;
  // A plugin with its own Settings tab opens there. Every other plugin opens in the Installed list.
  const activePluginId =
    routePluginId !== null && pluginHasSettingsTab(routePluginId)
      ? routePluginId
      : null;
  const machineMatch = matchPath(
    SETTINGS_MACHINE_ROUTE_PATH,
    location.pathname,
  );
  const activeMachineId = machineMatch?.params.hostId ?? null;
  const projectMatch = matchPath(
    SETTINGS_PROJECT_ROUTE_PATH,
    location.pathname,
  );
  const activeProjectId = projectMatch?.params.projectId ?? null;
  const rawSectionParam = sectionMatch?.params.section;
  // Command Guard moved into Defaults (2026-12-03); keep old links working.
  const sectionParam =
    rawSectionParam === "command-guard" ? "defaults" : rawSectionParam;
  const hasUnknownSection =
    sectionParam !== undefined && !isSettingsSectionId(sectionParam);
  const activeSection: SettingsSectionId | null =
    routePluginId !== null && activePluginId === null
      ? "plugins"
      : activeMachineId !== null
        ? "machines"
        : activeProjectId !== null
          ? "projects"
          : activePluginId !== null
            ? null
            : sectionParam !== undefined && isSettingsSectionId(sectionParam)
              ? sectionParam
              : "general";

  const installedPlugins = pluginListQuery.data?.plugins ?? [];
  const isCompactViewport = useIsCompactViewport();
  // Keep Awake keeps the Mac awake: a phone has nothing to set there.
  const pluginEntries = buildPluginSettingsEntries({
    installedPlugins,
    settingsSections,
  }).filter(
    (entry) =>
      !GENERAL_PAGE_PLUGINS.has(entry.id) &&
      !(isCompactViewport && MAC_ONLY_PLUGIN_SETTINGS.has(entry.id)),
  );

  return {
    activePluginId,
    activeSection,
    hasUnknownSection,
    pluginEntries,
    sections,
  };
}
