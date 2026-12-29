import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import type { ComponentProps, ReactNode } from "react";
import { useNavigate } from "react-router";
import { useAppCommandRunner } from "@/components/commands/AppCommandProvider";
import {
  PluginNavSidebarItems,
  ResourceNavSidebarItem,
  type BuiltInSidebarNavEntry,
  type SidebarNavActivationModifiers,
} from "@/components/plugin/PluginNavSidebarItems";
import { DEFAULT_BUILT_IN_SIDEBAR_NAVIGATION_ORDER } from "@/components/plugin/pluginNavSidebarOrder";
import {
  getPluginsRoutePath,
  getSkillsRoutePath,
} from "@cloudroom/client-core";
import { isPluginsRoutePath, isSkillsRoutePath } from "@/lib/links/routes";
import { TeamSkillsDot } from "./TeamSkillsDot";
import {
  ProjectListNewThreadAction,
  ProjectListSearchThreadsAction,
} from "../project-list/action-buttons";

const HOST_PLUGIN_NAMESPACE = "__room__";

export type BuiltInSidebarNavigationProps = ComponentProps<
  typeof ProjectListNewThreadAction
> &
  ComponentProps<typeof ProjectListSearchThreadsAction> &
  Pick<
    ComponentProps<typeof PluginNavSidebarItems>,
    | "compactCustomizeMode"
    | "onCompactCustomizeModeChange"
    | "onNavigate"
    | "splitEnabled"
  >;

function makeHostEntry(spec: {
  id: string;
  title: string;
  icon: IconName;
  content: ReactNode;
  disabled?: boolean;
  onActivate: (modifiers: SidebarNavActivationModifiers) => void;
}): BuiltInSidebarNavEntry {
  return {
    kind: "built-in",
    pluginId: HOST_PLUGIN_NAMESPACE,
    id: spec.id,
    title: spec.title,
    icon: <Icon name={spec.icon} aria-hidden="true" />,
    content: spec.content,
    disabled: spec.disabled,
    onActivate: spec.onActivate,
  };
}

function makeResourceEntry(spec: {
  id: string;
  title: string;
  icon: IconName;
  badge?: ReactNode;
  routePath: string;
  isActive: (pathname: string) => boolean;
  onNavigate?: () => void;
  navigate: (path: string) => void;
}): BuiltInSidebarNavEntry {
  return makeHostEntry({
    id: spec.id,
    title: spec.title,
    icon: spec.icon,
    content: (
      <ResourceNavSidebarItem
        icon={spec.icon}
        title={spec.title}
        badge={spec.badge}
        routePath={spec.routePath}
        isRouteActive={spec.isActive}
        onNavigate={spec.onNavigate}
      />
    ),
    onActivate: () => {
      spec.onNavigate?.();
      spec.navigate(spec.routePath);
    },
  });
}

export function BuiltInSidebarNavigation({
  compactCustomizeMode,
  newThreadSplit,
  onCompactCustomizeModeChange,
  onNavigate,
  onNewChat,
  onSearchThreads,
  splitEnabled,
}: BuiltInSidebarNavigationProps) {
  const navigate = useNavigate();
  const commands = useAppCommandRunner();

  const goToRoute = (path: string) => {
    void navigate(path);
  };

  const builtInEntries: BuiltInSidebarNavEntry[] = [
    makeHostEntry({
      id: "new-thread",
      title: "New thread",
      icon: "MessageSquarePlus",
      disabled: !onNewChat,
      content: (
        <ProjectListNewThreadAction
          splitEnabled={splitEnabled}
          newThreadSplit={newThreadSplit}
          onNewChat={onNewChat}
        />
      ),
      onActivate: (mods) => {
        if (mods.metaKey || mods.ctrlKey) {
          newThreadSplit?.openInSplit();
        } else {
          onNewChat?.();
        }
      },
    }),
    makeHostEntry({
      id: "search-threads",
      title: "Search threads",
      icon: "Search",
      disabled: !commands.isCommandAvailable("thread.search", null),
      content: (
        <ProjectListSearchThreadsAction onSearchThreads={onSearchThreads} />
      ),
      onActivate: () => {
        onSearchThreads?.();
        commands.dispatch("thread.search", null);
      },
    }),
    makeResourceEntry({
      id: "extensions",
      title: "Plugins",
      icon: "Plug02",
      routePath: getPluginsRoutePath(),
      isActive: isPluginsRoutePath,
      onNavigate,
      navigate: goToRoute,
    }),
    makeResourceEntry({
      id: "skills",
      title: "Skills",
      icon: "Zap",
      badge: <TeamSkillsDot />,
      routePath: getSkillsRoutePath(),
      isActive: isSkillsRoutePath,
      onNavigate,
      navigate: goToRoute,
    }),
  ];

  return (
    <div
      className="contents"
      data-testid="built-in-sidebar-navigation"
      data-sidebar-navigation-unified="true"
    >
      <div className="contents" data-testid="app-sidebar-primary-actions">
        <PluginNavSidebarItems
          builtInEntries={builtInEntries}
          compactCustomizeMode={compactCustomizeMode}
          leadingOrderKeys={DEFAULT_BUILT_IN_SIDEBAR_NAVIGATION_ORDER}
          onCompactCustomizeModeChange={onCompactCustomizeModeChange}
          onNavigate={onNavigate}
          splitEnabled={splitEnabled}
        />
      </div>
    </div>
  );
}
