import { useCallback, useMemo, type ReactNode } from "react";
import type { Host } from "@cloudroom/domain";
import type { TerminalSession } from "@cloudroom/server-contract";
import { buildSecondaryPanelTabs } from "@/components/right-panel/shell/buildSecondaryPanelTabs";
import {
  LazyHostScopedFilePreviewTabContent,
  LazyNewTabPage,
  LazyThreadStorageFilePreviewTabContent,
  LazyThreadTerminalPanel,
  LazyWorkspaceFilePreviewTabContent,
} from "@/components/right-panel/shell/lazy-chunks";
import type { SecondaryPanelRenderableTab } from "@/components/right-panel/shell/panel-shell";
import type {
  SecondaryFileFixedPanelTab,
  TerminalFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import { TerminalHostSelector } from "@/components/right-panel/tabs/tab-primitives";
import type { PluginNewThreadPanelActionSlot } from "@/lib/plugins/slots";
import { isDesktopBrowserAvailable } from "@/lib/room-desktop";
import { createFileOpenerOriginalTab } from "../file-opener-tabs";
import { PluginPanelTabContent } from "../PluginPanelActions";

interface TabBodyRenderDeps {
  panelStateId: string;
  isOpen: boolean;
  isPersistedOpen: boolean;
  activateTab: (tabId: string) => void;
  openBrowser: (url?: string) => void;
  creatingTerminal: boolean;
  hostsLoading: boolean;
  terminalHosts: readonly Host[];
  selectedHost: Host | null;
  setPreferredHostId: (hostId: string | null) => void;
  startSelectedTerminal: (replaceNewTabId?: string) => void;
}

function renderTabBody(
  tab: SecondaryFileFixedPanelTab,
  deps: TabBodyRenderDeps,
): ReactNode {
  if (tab.kind === "browser") return null;

  if (tab.kind === "terminal") {
    if (tab.target === undefined) return null;
    return (
      <LazyThreadTerminalPanel
        canCreateTerminal
        fixedPanelTarget={tab.target}
        fixedTerminalId={tab.terminalId}
        isPanelOpen={deps.isOpen}
        isPanelPersistedOpen={deps.isPersistedOpen}
        panelStateId={deps.panelStateId}
        syncThreadId={null}
        target={tab.target}
      />
    );
  }

  if (tab.kind === "new-tab") {
    return (
      <LazyNewTabPage
        autoFocus={false}
        projectId={undefined}
        environmentId={null}
        currentThreadId=""
        onAutoFocusHandled={() => undefined}
        onSelect={() => undefined}
        onOpenBrowser={
          isDesktopBrowserAvailable()
            ? () => {
                deps.activateTab(tab.id);
                deps.openBrowser();
              }
            : undefined
        }
        onStartTerminal={() => {
          deps.activateTab(tab.id);
          deps.startSelectedTerminal(tab.id);
        }}
        showFileSearch={false}
        startTerminalDisabled={
          deps.creatingTerminal || deps.selectedHost?.status !== "connected"
        }
        startTerminalTrailing={
          <TerminalHostSelector
            disabled={deps.creatingTerminal}
            hosts={deps.terminalHosts}
            isLoading={deps.hostsLoading}
            onChange={deps.setPreferredHostId}
            selectedHostId={deps.selectedHost?.id ?? null}
          />
        }
      />
    );
  }

  if (tab.kind === "workspace-file-preview") {
    if (tab.environmentId === null) return null;
    return (
      <LazyWorkspaceFilePreviewTabContent
        activePath={tab.path}
        environmentId={tab.environmentId}
        isPanelOpen={deps.isOpen}
        lineRange={tab.lineRange}
        source={tab.source}
        statusLabel={tab.statusLabel}
      />
    );
  }

  if (tab.kind === "host-file-preview") {
    if (tab.hostId === null) return null;
    return (
      <LazyHostScopedFilePreviewTabContent
        activePath={tab.path}
        hostId={tab.hostId}
        isPanelOpen={deps.isOpen}
        lineRange={tab.lineRange}
      />
    );
  }

  if (tab.kind === "thread-storage-file-preview") {
    if (tab.threadId === null) return null;
    return (
      <LazyThreadStorageFilePreviewTabContent
        activePath={tab.path}
        isPanelOpen={deps.isOpen}
        lineRange={tab.lineRange}
        threadId={tab.threadId}
      />
    );
  }

  const fallbackOriginal = createFileOpenerOriginalTab(tab);
  return (
    <PluginPanelTabContent
      tab={tab}
      context={{ kind: "new-thread", projectId: null }}
      fileOpenerOriginal={
        fallbackOriginal === null
          ? undefined
          : renderTabBody(fallbackOriginal, deps)
      }
    />
  );
}

interface TerminalPickerControls {
  terminalsById: ReadonlyMap<string, TerminalSession>;
  closeTerminalTab: (tab: TerminalFixedPanelTab) => void;
  creatingTerminal: boolean;
  hostsLoading: boolean;
  terminalHosts: readonly Host[];
  selectedHost: Host | null;
  setPreferredHostId: (hostId: string | null) => void;
  startSelectedTerminal: (replaceNewTabId?: string) => void;
}

export function usePluginRightPanelTabs({
  orderedTabs,
  pluginActions,
  panelStateId,
  isOpen,
  isPersistedOpen,
  activateTab,
  closeTab,
  revealPanel,
  openBrowser,
  terminals,
}: {
  orderedTabs: readonly SecondaryFileFixedPanelTab[];
  pluginActions: readonly PluginNewThreadPanelActionSlot[];
  panelStateId: string;
  isOpen: boolean;
  isPersistedOpen: boolean;
  activateTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  revealPanel: () => void;
  openBrowser: (url?: string) => void;
  terminals: TerminalPickerControls;
}): readonly SecondaryPanelRenderableTab[] {
  const {
    terminalsById,
    closeTerminalTab,
    creatingTerminal,
    hostsLoading,
    terminalHosts,
    selectedHost,
    setPreferredHostId,
    startSelectedTerminal,
  } = terminals;
  const renderDeps = useMemo<TabBodyRenderDeps>(
    () => ({
      panelStateId,
      isOpen,
      isPersistedOpen,
      activateTab,
      openBrowser,
      creatingTerminal,
      hostsLoading,
      terminalHosts,
      selectedHost,
      setPreferredHostId,
      startSelectedTerminal,
    }),
    [
      activateTab,
      creatingTerminal,
      hostsLoading,
      isOpen,
      isPersistedOpen,
      openBrowser,
      panelStateId,
      selectedHost,
      setPreferredHostId,
      startSelectedTerminal,
      terminalHosts,
    ],
  );

  const validTabs = useMemo(
    () =>
      orderedTabs.filter(
        (tab) => tab.kind !== "terminal" || tab.target !== undefined,
      ),
    [orderedTabs],
  );

  const selectAndRevealTab = useCallback(
    (tabId: string) => {
      activateTab(tabId);
      revealPanel();
    },
    [activateTab, revealPanel],
  );

  const selectTerminalById = useCallback(
    (terminalId: string) => {
      const match = validTabs.find(
        (tab) => tab.kind === "terminal" && tab.terminalId === terminalId,
      );
      if (!match) return;
      activateTab(match.id);
      revealPanel();
    },
    [activateTab, revealPanel, validTabs],
  );

  const closeTerminalById = useCallback(
    (terminalId: string) => {
      const match = validTabs.find(
        (tab) => tab.kind === "terminal" && tab.terminalId === terminalId,
      );
      if (match?.kind === "terminal") {
        closeTerminalTab(match);
      }
    },
    [closeTerminalTab, validTabs],
  );

  return useMemo(
    () =>
      buildSecondaryPanelTabs({
        tabs: validTabs,
        pluginActions,
        terminalsById,
        activateTab: selectAndRevealTab,
        closeTab,
        activateTerminal: selectTerminalById,
        closeTerminal: closeTerminalById,
        renderContent: (tab) => renderTabBody(tab, renderDeps),
      }).map((entry) => {
        if (
          entry.tab.kind === "plugin-panel" ||
          entry.tab.kind === "terminal"
        ) {
          return { ...entry, contentFillsRegion: true };
        }
        if (
          (entry.tab.kind === "workspace-file-preview" ||
            entry.tab.kind === "host-file-preview" ||
            entry.tab.kind === "thread-storage-file-preview") &&
          entry.tab.path.includes("\\")
        ) {
          const segments = entry.tab.path.split(/[\\/]/u).filter(Boolean);
          return { ...entry, label: segments.at(-1) ?? entry.tab.path };
        }
        return entry;
      }),
    [
      closeTab,
      closeTerminalById,
      pluginActions,
      renderDeps,
      selectAndRevealTab,
      selectTerminalById,
      terminalsById,
      validTabs,
    ],
  );
}
