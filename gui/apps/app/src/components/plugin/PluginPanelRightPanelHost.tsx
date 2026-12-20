import type { ReactNode } from "react";
import { getCompactPanelPresentation } from "@/components/right-panel/shell/panel-tokens";
import { SecondaryPanelLayout } from "@/components/right-panel/shell/responsive-panel-host";
import { useThreadFileTabs } from "@/components/right-panel/store/use-panel-tabs";
import { AppNavigationHostProvider } from "@/lib/app-navigation-host";
import { usePluginSlots } from "@/lib/plugin-slots";
import { isDesktopBrowserAvailable } from "@/lib/room-desktop";
import { UrlOpenRoutingProvider } from "@/lib/url-open-routing";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import { getPluginPagePanelStateId } from "./plugin-page-panel-state";
import { createPluginRemountKey } from "./plugin-runtime-helpers";
import {
  usePluginPanelOpenState,
  usePluginSecondaryPanelRenderer,
} from "./right-panel/panel-chrome";
import { PluginRightPanelTogglePortal } from "./right-panel/state";
import { usePluginRightPanelTabs } from "./right-panel/tab-content";
import { usePluginFixedTabs } from "./right-panel/use-plugin-fixed-tabs";
import { usePluginPanelNavigation } from "./right-panel/use-plugin-panel-navigation";
import { usePluginPanelTerminals } from "./right-panel/use-plugin-panel-terminals";

interface PluginPanelRightPanelHostProps {
  children: ReactNode;
  panelPath: string;
  pluginId: string;
  subPath: string;
  flushPageInsets?: boolean;
  paneId?: string;
}

export function PluginPanelRightPanelHost({
  children,
  panelPath,
  pluginId,
  subPath,
  flushPageInsets = false,
  paneId,
}: PluginPanelRightPanelHostProps) {
  const { navPanels, newThreadPanelActions } = usePluginSlots();
  const paneContext = useOptionalPaneContext();

  const panel =
    navPanels.find((c) => c.pluginId === pluginId && c.path === panelPath) ??
    null;
  const resolvedPaneId = paneId ?? paneContext?.paneId;
  const panelHostId = resolvedPaneId ?? "standalone";
  const panelStateId = getPluginPagePanelStateId({
    panelPath,
    paneId: resolvedPaneId,
    pluginId,
  });

  const openState = usePluginPanelOpenState({
    panel,
    panelPath,
    pluginId,
    panelStateId,
    subPath,
  });
  const { activeTab, fixedViewTabs, isOpen, isPersistedOpen } = openState;
  const isFocused = paneContext?.isFocused ?? true;

  const { fixedTabs, openFixedTab } = usePluginFixedTabs({
    pluginId,
    panelPath,
    panel,
    fixedViewTabs,
    panelStateId,
    subPath,
    isOpen,
    updatePanelState: openState.updatePanelState,
    revealPanel: openState.revealPanel,
  });
  const fileTabs = useThreadFileTabs({
    panelStateId,
    syncThreadId: null,
    environmentId: null,
    fileOwnerThreadId: null,
    onCloseLastTab: openState.closeCompactDrawer,
    preserveWorkspaceTabsAcrossContexts: true,
    storageFiles: undefined,
    terminalSessions: undefined,
  });
  const terminals = usePluginPanelTerminals({
    activeTab,
    isOpen,
    isCompactViewport: openState.isCompactViewport,
    isFocused,
    panelRegistered: panel !== null,
    closeTab: fileTabs.closeTab,
    updatePanelState: openState.updatePanelState,
    revealPanel: openState.revealPanel,
  });
  const navigation = usePluginPanelNavigation({
    panelRegistered: panel !== null,
    isFocused,
    isOpen,
    activeTab,
    fileTabs,
    revealPanel: openState.revealPanel,
    hidePanel: openState.hidePanel,
    openFixedTab,
  });
  const panelTabs = usePluginRightPanelTabs({
    orderedTabs: fileTabs.orderedSecondaryFileTabs,
    pluginActions: newThreadPanelActions,
    panelStateId,
    isOpen,
    isPersistedOpen,
    activateTab: fileTabs.activateTab,
    closeTab: fileTabs.closeTab,
    revealPanel: openState.revealPanel,
    openBrowser: navigation.openBrowser,
    terminals,
  });
  const renderPanel = usePluginSecondaryPanelRenderer({
    activeTab,
    fileTabs,
    panelTabs,
    fixedTabs,
    panelStateId,
    isOpen,
    onHidePanel: openState.hidePanel,
    onOpenNewTab: navigation.openNewTab,
  });

  const firstVisibleTabKind =
    fixedTabs[0]?.tab.kind ??
    panelTabs.find((tab) => tab.isHidden !== true)?.tab.kind;
  const insetClass = flushPageInsets
    ? "-m-4 h-[calc(100%+2rem)] md:-m-5 md:h-[calc(100%+2.5rem)]"
    : "h-full";

  return (
    <UrlOpenRoutingProvider
      openInAppBrowser={
        isDesktopBrowserAvailable() ? navigation.openBrowser : null
      }
    >
      <AppNavigationHostProvider
        capabilities={navigation.navigationCapabilities}
      >
        <PluginRightPanelTogglePortal
          panelStateId={panelStateId}
          panelKey={panel === null ? null : createPluginRemountKey(panel)}
          isOpen={isOpen}
          isHostedBySplitWorkspace={paneContext?.secondaryPanelHost != null}
          onToggle={navigation.togglePanel}
        />
        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${insetClass}`}
        >
          <SecondaryPanelLayout
            open={isOpen}
            onToggle={navigation.togglePanel}
            onClose={openState.hidePanel}
            panelGroupKey={`plugin-panel-host:${panelHostId}`}
            resetKey={panelStateId}
            contentKey={panelStateId}
            drawerLabel="Right panel"
            drawerFallback={null}
            mainPanelId={`plugin-panel-main-${panelHostId}`}
            main={children}
            composerHost={null}
            compactPresentation={getCompactPanelPresentation(
              activeTab?.kind,
              firstVisibleTabKind,
            )}
            renderPanel={renderPanel}
          />
        </div>
      </AppNavigationHostProvider>
    </UrlOpenRoutingProvider>
  );
}
