import type {
  ExperimentalSidebarNavigationAction,
  ExperimentalSidebarNavigationItem,
  ExperimentalSidebarNavigationShortcut,
} from "@cloudroom/plugin-sdk";
import type { PluginNavPanelSlot } from "@/lib/plugins/slots";
import {
  getPluginPanelRoutePath,
  getPluginsRoutePath,
  getSkillsRoutePath,
} from "@cloudroom/client-core";
import { isToolsRoutePath } from "@/lib/links/routes";

export const NEW_THREAD_NAVIGATION_ITEM_ID = "new-thread";
export const SEARCH_THREADS_NAVIGATION_ITEM_ID = "search-threads";
export const PLUGINS_NAVIGATION_ITEM_ID = "extensions";
export const SKILLS_NAVIGATION_ITEM_ID = "skills";

type ItemSplitProps =
  ExperimentalSidebarNavigationItem["experimental_splitProps"];

export interface SidebarNavModelArgs {
  navPanels: readonly PluginNavPanelSlot[];
  newThreadDisabled: boolean;
  newThreadShortcut: ExperimentalSidebarNavigationShortcut | null;
  searchThreadsDisabled: boolean;
  searchThreadsShortcut: ExperimentalSidebarNavigationShortcut | null;
  splitPropsFor(
    action: ExperimentalSidebarNavigationAction,
    label: string,
  ): ItemSplitProps;
}

export interface SidebarNavigationActivationHandlers {
  newThread(openInSplit: boolean): void;
  searchThreads(): void;
  openResourceWorkspace(itemId: string): void;
  openPluginPanel(
    action: Extract<
      ExperimentalSidebarNavigationAction,
      { kind: "open-plugin-panel" }
    >,
    openInSplit: boolean,
  ): void;
}

const RESOURCE_PATH_GETTERS: Record<string, () => string> = {
  [PLUGINS_NAVIGATION_ITEM_ID]: getPluginsRoutePath,
  [SKILLS_NAVIGATION_ITEM_ID]: getSkillsRoutePath,
};

export function getResourceNavigationItemRoutePath(
  itemId: string,
): string | null {
  const getter = RESOURCE_PATH_GETTERS[itemId];
  return getter ? getter() : null;
}

export function getPluginPanelNavigationItemId(
  panel: Pick<PluginNavPanelSlot, "pluginId" | "id">,
): string {
  const encodedPlugin = encodeURIComponent(panel.pluginId);
  const encodedPanel = encodeURIComponent(panel.id);
  return `plugin-panel:${encodedPlugin}/${encodedPanel}`;
}

function pathStartsWithSegment(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

interface HostItemSpec {
  id: string;
  label: string;
  iconName: "new-thread" | "search" | "extensions";
  action: ExperimentalSidebarNavigationAction;
  supportsSplit?: boolean;
  resolveState?: (args: SidebarNavModelArgs) => {
    disabled: boolean;
    shortcut: ExperimentalSidebarNavigationShortcut | null;
  };
}

const HOST_ITEM_SPECS: readonly HostItemSpec[] = [
  {
    id: NEW_THREAD_NAVIGATION_ITEM_ID,
    label: "New thread",
    iconName: "new-thread",
    action: { kind: "new-thread" },
    supportsSplit: true,
    resolveState: (args) => ({
      disabled: args.newThreadDisabled,
      shortcut: args.newThreadShortcut,
    }),
  },
  {
    id: SEARCH_THREADS_NAVIGATION_ITEM_ID,
    label: "Search threads",
    iconName: "search",
    action: { kind: "search-threads" },
    resolveState: (args) => ({
      disabled: args.searchThreadsDisabled,
      shortcut: args.searchThreadsShortcut,
    }),
  },
  {
    id: PLUGINS_NAVIGATION_ITEM_ID,
    label: "Plugins",
    iconName: "extensions",
    action: { kind: "open-extensions" },
  },
  {
    id: SKILLS_NAVIGATION_ITEM_ID,
    label: "Skills",
    iconName: "extensions",
    action: { kind: "open-extensions" },
  },
];

export function createSidebarNavigationItems(
  args: SidebarNavModelArgs,
): readonly ExperimentalSidebarNavigationItem[] {
  const hostItems = HOST_ITEM_SPECS.map<ExperimentalSidebarNavigationItem>(
    (spec) => {
      const state = spec.resolveState?.(args);
      return {
        id: spec.id,
        label: spec.label,
        icon: { kind: "host", name: spec.iconName },
        action: spec.action,
        isDisabled: state?.disabled ?? false,
        shortcut: state?.shortcut ?? null,
        experimental_splitProps: spec.supportsSplit
          ? args.splitPropsFor(spec.action, spec.label)
          : {},
      };
    },
  );

  const pluginItems = args.navPanels.map<ExperimentalSidebarNavigationItem>(
    (panel) => {
      const action: ExperimentalSidebarNavigationAction = {
        kind: "open-plugin-panel",
        pluginId: panel.pluginId,
        panelId: panel.id,
      };
      return {
        id: getPluginPanelNavigationItemId(panel),
        label: panel.title,
        icon: { kind: "plugin", pluginId: panel.pluginId, icon: panel.icon },
        action,
        isDisabled: false,
        shortcut: null,
        experimental_splitProps: args.splitPropsFor(action, panel.title),
      };
    },
  );

  return hostItems.concat(pluginItems);
}

export function resolveActiveSidebarNavigationItemId({
  items,
  pathname,
  navPanels,
}: {
  items: readonly ExperimentalSidebarNavigationItem[];
  pathname: string;
  navPanels: readonly PluginNavPanelSlot[];
}): string | null {
  if (pathname === "/") {
    return NEW_THREAD_NAVIGATION_ITEM_ID;
  }

  if (isToolsRoutePath(pathname)) {
    const candidate = pathStartsWithSegment(pathname, getSkillsRoutePath())
      ? SKILLS_NAVIGATION_ITEM_ID
      : PLUGINS_NAVIGATION_ITEM_ID;
    return items.find((item) => item.id === candidate)?.id ?? null;
  }

  const matched = navPanels.find((panel) =>
    pathStartsWithSegment(
      pathname,
      getPluginPanelRoutePath({ pluginId: panel.pluginId, path: panel.path }),
    ),
  );
  return matched ? getPluginPanelNavigationItemId(matched) : null;
}

export function activateSidebarNavigationItem(
  items: readonly ExperimentalSidebarNavigationItem[],
  itemId: string,
  openInSplit: boolean,
  handlers: SidebarNavigationActivationHandlers,
): void {
  const target = items.find((item) => item.id === itemId);
  if (!target || target.isDisabled) return;

  const { action } = target;
  if (action.kind === "new-thread") {
    handlers.newThread(openInSplit);
  } else if (action.kind === "search-threads") {
    handlers.searchThreads();
  } else if (action.kind === "open-extensions") {
    handlers.openResourceWorkspace(target.id);
  } else {
    handlers.openPluginPanel(action, openInSplit);
  }
}
