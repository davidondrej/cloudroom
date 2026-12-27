import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { useAtom } from "jotai";
import {
  LazyBrowserTabDeck,
  LazyThreadSecondaryPanel,
} from "@/components/right-panel/shell/lazy-chunks";
import type {
  SecondaryPanelFixedTab,
  SecondaryPanelRenderableTab,
} from "@/components/right-panel/shell/panel-shell";
import {
  useCloseFixedSecondaryPanel,
  useReconciledFixedPanelTabsState,
  useUpdateFixedPanelTabsState,
} from "@/components/right-panel/store/panel-atoms";
import type {
  BrowserFixedPanelTab,
  SecondaryFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import type { SecondaryPanelTabReorderHandler } from "@/components/right-panel/store/tab-ops";
import type { UpdateBrowserTabArgs } from "@/components/right-panel/store/use-panel-tabs";
import type { PluginNavPanelSlot } from "@/lib/plugins/slots";
import { compactDrawerOpenAtomFamily } from "./state";
import { buildPluginFixedViewTabs } from "./use-plugin-fixed-tabs";

export function usePluginPanelOpenState({
  panel,
  panelPath,
  pluginId,
  panelStateId,
  subPath,
}: {
  panel: PluginNavPanelSlot | null;
  panelPath: string;
  pluginId: string;
  panelStateId: string;
  subPath: string;
}) {
  const isCompactViewport = useIsCompactViewport();
  const [compactOpen, setCompactOpen] = useAtom(
    compactDrawerOpenAtomFamily(panelStateId),
  );
  const updatePanelState = useUpdateFixedPanelTabsState(panelStateId, null);
  const closePersistedPanel = useCloseFixedSecondaryPanel(panelStateId, null);
  const fixedViewTabs = useMemo(
    () => buildPluginFixedViewTabs(panel, panelPath, pluginId),
    [panel, panelPath, pluginId],
  );
  const panelState = useReconciledFixedPanelTabsState({
    fixedTabs: fixedViewTabs,
    isAuthoritative: panel !== null,
    openFirstFixedTabWhenEmpty: true,
    panelStateId,
    syncThreadId: null,
  });

  const closeCompactDrawer = useCallback(() => {
    setCompactOpen(false);
  }, [setCompactOpen]);

  useEffect(() => {
    closeCompactDrawer();
  }, [closeCompactDrawer, subPath]);

  const revealPanel = useCallback(() => {
    if (isCompactViewport) {
      setCompactOpen(true);
      return;
    }
    updatePanelState((state) => ({
      ...state,
      secondary: { ...state.secondary, isOpen: true },
    }));
  }, [isCompactViewport, setCompactOpen, updatePanelState]);

  const hidePanel = useCallback(() => {
    if (isCompactViewport) {
      closeCompactDrawer();
      return;
    }
    closePersistedPanel();
  }, [closeCompactDrawer, closePersistedPanel, isCompactViewport]);

  const isOpen = isCompactViewport ? compactOpen : panelState.secondary.isOpen;
  const activeTab =
    panelState.secondary.tabs.find(
      (candidate) => candidate.id === panelState.secondary.activeTabId,
    ) ?? null;

  return {
    isCompactViewport,
    isOpen,
    isPersistedOpen: panelState.secondary.isOpen,
    activeTab,
    fixedViewTabs,
    closeCompactDrawer,
    updatePanelState,
    revealPanel,
    hidePanel,
  };
}

export function usePluginSecondaryPanelRenderer({
  activeTab,
  fileTabs,
  panelTabs,
  fixedTabs,
  panelStateId,
  isOpen,
  onHidePanel,
  onOpenNewTab,
}: {
  activeTab: SecondaryFixedPanelTab | null;
  fileTabs: {
    activeBrowserTab: BrowserFixedPanelTab | null;
    browserTabs: readonly BrowserFixedPanelTab[];
    reorderTab: SecondaryPanelTabReorderHandler;
    updateBrowserTab: (args: UpdateBrowserTabArgs) => void;
  };
  panelTabs: readonly SecondaryPanelRenderableTab[];
  fixedTabs: readonly SecondaryPanelFixedTab[];
  panelStateId: string;
  isOpen: boolean;
  onHidePanel: () => void;
  onOpenNewTab: () => void;
}) {
  const {
    activeBrowserTab,
    browserTabs,
    reorderTab: onTabReorder,
    updateBrowserTab: onUpdateBrowserTab,
  } = fileTabs;
  return useCallback(
    ({
      presentation,
      canShowNativeBrowserView,
      isMainCollapsed,
      onToggleMainCollapse,
      resizablePanelId,
    }: {
      presentation: "inline" | "drawer";
      canShowNativeBrowserView: boolean;
      isMainCollapsed: boolean;
      onToggleMainCollapse: () => void;
      resizablePanelId?: string;
    }): ReactNode => {
      const renderDeck = (
        activeBrowserTabId: string | null,
        canHandleBrowserCommands: boolean,
        onNativeFocus?: () => void,
      ) =>
        browserTabs.length === 0 ? null : (
          <LazyBrowserTabDeck
            browserTabs={browserTabs}
            activeBrowserTabId={activeBrowserTabId}
            environmentId={null}
            canShowNativeBrowserView={canShowNativeBrowserView}
            canHandleBrowserCommands={canHandleBrowserCommands}
            onNativeFocus={onNativeFocus}
            threadId={panelStateId}
            onUpdate={onUpdateBrowserTab}
          />
        );

      return (
        <LazyThreadSecondaryPanel
          drawerFallback={renderDeck(
            activeBrowserTab?.id ?? null,
            canShowNativeBrowserView,
          )}
          activeTab={activeTab}
          canUseGitUi={false}
          metadataContent={null}
          tabs={panelTabs}
          splitPanelStateId={panelStateId}
          onTabReorder={onTabReorder}
          renderBrowserDeck={(activeBrowserTabId, pane) =>
            renderDeck(
              activeBrowserTabId,
              canShowNativeBrowserView && pane.isFocused,
              pane.onFocusPane,
            )
          }
          isOpen={isOpen}
          fixedTabs={fixedTabs}
          showConversationCollapseControl={false}
          onPanelFocus={() => undefined}
          onCollapse={onHidePanel}
          onClose={onHidePanel}
          onOpenNewTab={onOpenNewTab}
          isConversationCollapsed={isMainCollapsed}
          onToggleConversationCollapse={onToggleMainCollapse}
          renderAsDrawer={presentation === "drawer"}
          resizablePanelId={resizablePanelId}
        />
      );
    },
    [
      activeBrowserTab,
      activeTab,
      browserTabs,
      fixedTabs,
      isOpen,
      onHidePanel,
      onOpenNewTab,
      onTabReorder,
      onUpdateBrowserTab,
      panelStateId,
      panelTabs,
    ],
  );
}
