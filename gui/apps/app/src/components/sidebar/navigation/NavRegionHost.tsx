import type {
  ExperimentalSidebarNavigationAction,
  ExperimentalSidebarNavigationActivationOptions,
  ExperimentalSidebarNavigationItem,
} from "@cloudroom/plugin-sdk";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  useCallback,
  useMemo,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useLocation, useNavigate } from "react-router";
import {
  useAppCommandRunner,
  useAppCommandShortcut,
} from "@/components/commands/AppCommandProvider";
import { PluginReplacementSlot } from "@/components/plugin/PluginReplacementSlot";
import { appToast } from "@/components/ui/app-toast";
import { useSidebar } from "@/components/ui/sidebar";
import { useCommittedRef } from "@/hooks/useLatestRef";
import { usePluginSlots, type PluginNavPanelSlot } from "@/lib/plugins/slots";
import { getPluginPanelRoutePath } from "@cloudroom/client-core";
import type { PaneContent } from "@/lib/split/layout";
import { useSidebarNavigationReplacement } from "../sidebarNavigationProvider";
import { usePaneContentSplitActions } from "../usePaneContentSplitDrag";
import {
  BuiltInSidebarNavigation,
  type BuiltInSidebarNavigationProps,
} from "./BuiltInNavBar";
import {
  activateSidebarNavigationItem,
  createSidebarNavigationItems,
  getResourceNavigationItemRoutePath,
  resolveActiveSidebarNavigationItemId,
  type SidebarNavigationActivationHandlers,
} from "./nav-model";

const NEW_THREAD_CONTENT: PaneContent = { kind: "new-thread" };

function findNavPanel(
  panels: readonly PluginNavPanelSlot[],
  pluginId: string,
  panelId: string,
): PluginNavPanelSlot | undefined {
  for (const panel of panels) {
    if (panel.pluginId === pluginId && panel.id === panelId) {
      return panel;
    }
  }
  return undefined;
}

function toPaneContent(
  action: ExperimentalSidebarNavigationAction,
  panels: readonly PluginNavPanelSlot[],
): PaneContent | null {
  if (action.kind === "new-thread") {
    return NEW_THREAD_CONTENT;
  }
  if (action.kind !== "open-plugin-panel") {
    return null;
  }
  const panel = findNavPanel(panels, action.pluginId, action.panelId);
  if (!panel) return null;
  return {
    kind: "plugin-panel",
    pluginId: panel.pluginId,
    panelPath: panel.path,
    subPath: "",
  };
}

function serializeSlotIdentity(slot: {
  pluginId: string;
  id: string;
  generation: number;
}): string {
  return `${slot.pluginId}/${slot.id}/${slot.generation}`;
}

function useNavActivationController(args: {
  activeOwnerId: string;
  items: readonly ExperimentalSidebarNavigationItem[];
  navPanels: readonly PluginNavPanelSlot[];
  props: BuiltInSidebarNavigationProps;
  split: ReturnType<typeof usePaneContentSplitActions>;
}) {
  const navigate = useNavigate();
  const commands = useAppCommandRunner();
  const stateRef = useCommittedRef({ ...args, commands, navigate });

  return useCallback(
    (
      callerId: string,
      itemId: string,
      options: ExperimentalSidebarNavigationActivationOptions,
    ) => {
      const cur = stateRef.current;
      if (callerId !== cur.activeOwnerId) return;

      const splitEnabled = cur.props.splitEnabled === true;
      const openSplit = (content: PaneContent, label: string) =>
        cur.split.openInSplit({
          content,
          enabled: splitEnabled,
          label,
          onNavigate: cur.props.onNavigate,
        });

      const handlers: SidebarNavigationActivationHandlers = {
        newThread: (inSplit) =>
          inSplit
            ? openSplit(NEW_THREAD_CONTENT, "New thread")
            : cur.props.onNewChat?.(),
        searchThreads: () => {
          cur.props.onSearchThreads?.();
          cur.commands.dispatch("thread.search", null);
        },
        openResourceWorkspace: (targetId) => {
          const path = getResourceNavigationItemRoutePath(targetId);
          if (!path) return;
          cur.props.onNavigate?.();
          void cur.navigate(path);
        },
        openPluginPanel: (action, inSplit) => {
          const panel = findNavPanel(
            cur.navPanels,
            action.pluginId,
            action.panelId,
          );
          if (!panel) return;
          if (inSplit) {
            openSplit(
              {
                kind: "plugin-panel",
                pluginId: panel.pluginId,
                panelPath: panel.path,
                subPath: "",
              },
              panel.title,
            );
            return;
          }
          cur.props.onNavigate?.();
          void cur.navigate(
            getPluginPanelRoutePath({
              pluginId: panel.pluginId,
              path: panel.path,
            }),
          );
        },
      };

      activateSidebarNavigationItem(
        cur.items,
        itemId,
        options.openInSplit,
        handlers,
      );
    },
    [stateRef],
  );
}

export function SidebarNavigationRegion(props: BuiltInSidebarNavigationProps) {
  const { navPanels } = usePluginSlots();
  const replacement = useSidebarNavigationReplacement();
  const { isCompactViewport } = useSidebar();
  const { pathname } = useLocation();
  const commands = useAppCommandRunner();
  const split = usePaneContentSplitActions();
  const newShortcut = useAppCommandShortcut("thread.new");
  const findShortcut = useAppCommandShortcut("thread.search");

  const splitPropsFor = useCallback(
    (
      action: ExperimentalSidebarNavigationAction,
      label: string,
    ): ExperimentalSidebarNavigationItem["experimental_splitProps"] => {
      const content = toPaneContent(action, navPanels);
      if (!content || split.isCompact) return {};
      return {
        onPointerDown: (event: ReactPointerEvent<HTMLElement>) =>
          split.beginDrag(event, {
            content,
            enabled: props.splitEnabled === true,
            label,
            onNavigate: props.onNavigate,
          }),
      };
    },
    [navPanels, props.onNavigate, props.splitEnabled, split],
  );

  const items = useMemo(
    () =>
      createSidebarNavigationItems({
        navPanels,
        newThreadDisabled: !props.onNewChat,
        newThreadShortcut: newShortcut
          ? {
              label: newShortcut.label,
              ariaKeyShortcuts: newShortcut.ariaKeyshortcuts,
            }
          : null,
        searchThreadsDisabled: !commands.isCommandAvailable(
          "thread.search",
          null,
        ),
        searchThreadsShortcut: findShortcut
          ? {
              label: findShortcut.label,
              ariaKeyShortcuts: findShortcut.ariaKeyshortcuts,
            }
          : null,
        splitPropsFor,
      }),
    [
      commands,
      findShortcut,
      navPanels,
      newShortcut,
      props.onNewChat,
      splitPropsFor,
    ],
  );

  const activeItemId = resolveActiveSidebarNavigationItemId({
    items,
    pathname,
    navPanels,
  });

  const activeOwnerId =
    replacement.kind === "plugin"
      ? serializeSlotIdentity(replacement.registration)
      : "owner";

  const activateForSlot = useNavActivationController({
    activeOwnerId,
    items,
    navPanels,
    props,
    split,
  });

  const notifyCrash = (pluginId: string) => {
    const title =
      replacement.kind === "plugin" ? replacement.registration.title : "Plugin";
    appToast.error("Sidebar navigation plugin crashed", {
      description: `${title} (${pluginId}) stopped working, so Cloudroom's own navigation is back.`,
    });
  };

  return (
    <nav
      aria-label="Sidebar navigation"
      data-testid="sidebar-navigation-region"
      className={cn(
        props.compactCustomizeMode && "flex min-h-0 flex-1 flex-col",
      )}
    >
      <PluginReplacementSlot
        replacement={replacement}
        original={<BuiltInSidebarNavigation {...props} />}
        slotKind="sidebarNavigation"
        onCrash={notifyCrash}
      >
        {(slot, OriginalNav) => {
          const callerId = serializeSlotIdentity(slot);
          const NavPlugin = slot.component;
          return (
            <NavPlugin
              items={items}
              activeItemId={activeItemId}
              isCompactViewport={isCompactViewport}
              experimental_activate={(itemId, opts) =>
                activateForSlot(callerId, itemId, opts)
              }
              experimental_Original={OriginalNav}
            />
          );
        }}
      </PluginReplacementSlot>
    </nav>
  );
}
