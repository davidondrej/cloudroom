import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import {
  getProjectComposeRoutePath,
  getThreadRoutePath,
  type HostFileTabState,
  type PromptDraftAttachment,
  type ThreadStorageFileTabState,
  type WorkspaceFileTabState,
} from "@cloudroom/client-core";
import { findLocalPathProjectSourceForHost } from "@cloudroom/domain";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";
import type { TerminalSession } from "@cloudroom/server-contract";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { usePluginNewThreadPanelActions } from "@/components/plugin/PluginPanelActions";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type { NewThreadComposerState } from "@/components/promptbox/NewThreadComposer";
import { buildSecondaryPanelTabs } from "@/components/right-panel/shell/buildSecondaryPanelTabs";
import { LazyBrowserTabDeck } from "@/components/right-panel/shell/lazy-chunks";
import type { SecondaryPanelPaneRenderContext } from "@/components/right-panel/shell/panel-shell";
import {
  useFixedPanelTabsState,
  useFixedPanelTabsStorageMaintenance,
  useRemoveFixedRightTerminalTab,
  useSetFixedRightTerminalActiveTerminal,
  useTouchFixedPanelTabsState,
  useUpdateFixedPanelTabsState,
} from "@/components/right-panel/store/panel-atoms";
import { createNewTabFixedPanelTab } from "@/components/right-panel/store/tab-model";
import { buildTerminalSyncedSecondaryFileTabs, isSecondaryFileTab, syncTerminalTabsInFixedPanelState } from "@/components/right-panel/store/tab-ops";
import { useThreadFileTabs, type FileSearchSelection } from "@/components/right-panel/store/use-panel-tabs";
import type { BrowserAddressFocusRequest } from "@/components/right-panel/tabs/browser-tab";
import { shouldLoadThreadStorageFileList, useThreadStorageViewer } from "@/components/right-panel/tabs/thread-storage";
import { DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS } from "@/components/thread/terminal/useThreadTerminalController";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import {
  useCloseEnvironmentTerminal,
  useCloseTerminal,
  useCreateEnvironmentTerminal,
  useCreateTerminal,
  useEnvironmentTerminals,
  useTerminals,
} from "@/hooks/queries/thread-terminal-queries";
import { resolveUrlOpenTarget, useOpenLinksInAppBrowserPreference } from "@/lib/links/link-target";
import { toFilePreviewLineRange } from "@/lib/links/plugin-files";
import { isRoutePath } from "@/lib/links/routes";
import type { FileOpenerOverride } from "@/lib/plugins/resolvers";
import { usePluginSlots } from "@/lib/plugins/slots";
import { getDesktopBrowserApi, isDesktopBrowserAvailable } from "@/lib/room-desktop";
import { openAppFixedTabFromDestinations, type AppFilePreviewIntent, type AppFixedTabOpenIntent } from "@/lib/shell/navigation";
import { buildRootComposeTerminalSessions, canCreateRootComposeTerminal } from "./compose-helpers";
import { ROOT_COMPOSE_FIXED_PANEL_STATE_ID, type RootComposeTerminalTarget } from "./compose-panel-tab";
import { getActiveFixedSecondaryTab, useSetThreadSecondaryPanelSelection } from "../thread-detail/threadSecondaryPanelSelection";
import {
  useThreadSecondaryPanelDrawerVisibility,
  useThreadSecondaryPanelVisibility,
  type ThreadSecondaryPanelHostFileOpenHandler,
} from "../thread-detail/useThreadSecondaryPanelVisibility";

const LazyPanelTabContent = lazy(() => import("./compose-panel-tab").then((m) => ({ default: m.RootComposePanelTabContent })));
const EMPTY_SESSIONS: readonly TerminalSession[] = [];
const EMPTY_DETAILS = (
  <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pt-1">
    <EmptyStatePanel className="rounded-lg">No thread details available.</EmptyStatePanel>
  </div>
);

export function useRootComposePanel({
  composer,
  isCompact,
  isFocusedPane,
  isHidden,
  onSelectionAddToChat,
}: {
  composer: NewThreadComposerState;
  isCompact: boolean;
  isFocusedPane: boolean;
  isHidden: boolean;
  onSelectionAddToChat: (text: string, attachments?: readonly PromptDraftAttachment[]) => void;
}) {
  const navigate = useNavigate();
  useFixedPanelTabsStorageMaintenance();

  const { projectId, isProjectless, projects, projectSources, connectedHostIds, primaryHostId, parsedEnvironment, projectHostId, panelThreadId } = composer;
  const panelEnvId = parsedEnvironment?.type === "reuse" ? parsedEnvironment.environmentId : null;

  const panelState = useFixedPanelTabsState(ROOT_COMPOSE_FIXED_PANEL_STATE_ID, null);
  const isPersistedOpen = panelState.secondary.isOpen;
  const activeTab = getActiveFixedSecondaryTab({ fixedPanelTabsState: panelState });
  const drawer = useThreadSecondaryPanelDrawerVisibility({ isCompactViewport: isCompact, threadId: ROOT_COMPOSE_FIXED_PANEL_STATE_ID });
  const isPanelOpen = isCompact ? drawer.isDrawerVisible : isPersistedOpen;

  const touchPanel = useTouchFixedPanelTabsState(ROOT_COMPOSE_FIXED_PANEL_STATE_ID, null);
  const updatePanel = useUpdateFixedPanelTabsState(ROOT_COMPOSE_FIXED_PANEL_STATE_ID, null);
  const setActiveTerminal = useSetFixedRightTerminalActiveTerminal(ROOT_COMPOSE_FIXED_PANEL_STATE_ID, null);
  const removeTerminalTab = useRemoveFixedRightTerminalTab(ROOT_COMPOSE_FIXED_PANEL_STATE_ID, null, drawer.closeDrawer);
  const setPanelSelection = useSetThreadSecondaryPanelSelection(ROOT_COMPOSE_FIXED_PANEL_STATE_ID, null);

  const [autoFocusTerminal, setAutoFocusTerminal] = useState(false);
  const [autoFocusNewTab, setAutoFocusNewTab] = useState(false);
  const [addressFocus, setAddressFocus] = useState<BrowserAddressFocusRequest | null>(null);
  const clearTermFocus = useCallback(() => setAutoFocusTerminal(false), []);
  const clearNewTabFocus = useCallback(() => setAutoFocusNewTab(false), []);

  const { data: panelEnv } = useEnvironment(panelEnvId, { enabled: !isHidden && panelEnvId !== null, staleTime: 5_000 });

  const terminalTarget = useMemo<RootComposeTerminalTarget | null>(() => {
    if (panelEnvId !== null) return { kind: "environment", environmentId: panelEnvId };
    if (projectHostId === null) return null;
    const src = findLocalPathProjectSourceForHost(projectSources, projectHostId) ?? projectSources.find((s) => s.isDefault) ?? null;
    return src ? { kind: "host_path", hostId: src.hostId, cwd: src.path } : { kind: "host_path", hostId: projectHostId, cwd: null };
  }, [panelEnvId, projectHostId, projectSources]);

  const { checkThreadStorageFileExists, threadStorageFiles } = useThreadStorageViewer({
    fileListEnabled:
      !isHidden &&
      shouldLoadThreadStorageFileList({ hasThread: panelThreadId !== null, isSecondaryPanelOpen: isPanelOpen, secondaryTabs: panelState.secondary.tabs }),
    threadId: panelThreadId ?? undefined,
  });

  const envTerms = useEnvironmentTerminals(panelEnvId ?? "", { enabled: !isHidden && isPanelOpen && terminalTarget?.kind === "environment" });
  const hostTerms = useTerminals(
    terminalTarget?.kind === "host_path"
      ? { kind: "host_path", hostId: terminalTarget.hostId, ...(terminalTarget.cwd === null ? {} : { cwd: terminalTarget.cwd }) }
      : null,
    { enabled: !isHidden && isPanelOpen && terminalTarget?.kind === "host_path" },
  );

  const loadedTerminals = useMemo(
    () => buildRootComposeTerminalSessions({ environmentTerminalSessions: envTerms.data?.sessions, globalTerminalSessions: hostTerms.data?.sessions, terminalTarget }),
    [envTerms.data?.sessions, hostTerms.data?.sessions, terminalTarget],
  );
  const terminals = loadedTerminals ?? EMPTY_SESSIONS;
  const terminalsById = useMemo(() => new Map(terminals.map((s) => [s.id, s])), [terminals]);

  const { newThreadPanelActions: slotPanelActions } = usePluginSlots();
  const { browserTabs, activateTab, closeTab, openPluginPanel, openTab, orderedSecondaryFileTabs, reopenClosedTab, reorderTab, selectFileSearchResult, updateBrowserTab } =
    useThreadFileTabs({
      panelStateId: ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
      syncThreadId: null,
      environmentId: panelEnvId,
      fileOwnerThreadId: panelThreadId,
      onCloseLastTab: drawer.closeDrawer,
      preserveWorkspaceTabsAcrossContexts: true,
      projectHostId,
      projectId: isProjectless ? null : projectId,
      storageFileExists: checkThreadStorageFileExists,
      storageFiles: threadStorageFiles,
      terminalSessions: loadedTerminals,
    });

  const pluginActions = usePluginNewThreadPanelActions({ openPluginPanel, projectId: isProjectless ? null : projectId });
  const syncedTabs = useMemo(
    () => (loadedTerminals === undefined ? orderedSecondaryFileTabs : buildTerminalSyncedSecondaryFileTabs({ orderedTabs: orderedSecondaryFileTabs, terminalSessions: loadedTerminals })),
    [loadedTerminals, orderedSecondaryFileTabs],
  );
  useEffect(() => {
    if (loadedTerminals !== undefined) updatePanel((state) => syncTerminalTabsInFixedPanelState({ state, terminalSessions: terminals }));
  }, [loadedTerminals, terminals, updatePanel]);

  const canCreateTerminal = canCreateRootComposeTerminal({
    connectedHostIds,
    environmentHostId: panelEnv?.hostId,
    terminalTarget,
    environmentStatus: panelEnv?.status,
  });

  const closePersisted = useCallback(() => setPanelSelection(null), [setPanelSelection]);
  const togglePersisted = useCallback(() => (isPersistedOpen ? closePersisted() : void openTab({ kind: "new-tab" })), [closePersisted, isPersistedOpen, openTab]);
  const openPersistedWorkspace = useCallback((tab: WorkspaceFileTabState, opts?: { viewer?: FileOpenerOverride }) => openTab({ kind: "workspace-file-preview", tab }, opts), [openTab]);
  const openPersistedStorage = useCallback((tab: ThreadStorageFileTabState, opts?: { viewer?: FileOpenerOverride }) => openTab({ kind: "thread-storage-file-preview", tab }, opts), [openTab]);
  const openPersistedHost = useCallback<ThreadSecondaryPanelHostFileOpenHandler>((tab: HostFileTabState, opts) => openTab({ kind: "host-file-preview", tab }, opts), [openTab]);

  const { closePanel, openCompactDrawer, openHostFile, openStorageFile, openWorkspaceFile } = useThreadSecondaryPanelVisibility({
    closePersistedPanel: closePersisted,
    drawerVisibility: drawer,
    isCompactViewport: isCompact,
    isPersistedOpen,
    openPersistedCommitDiff: () => undefined,
    openPersistedDiffFile: () => undefined,
    openPersistedDiffPanel: () => undefined,
    openPersistedHostFile: openPersistedHost,
    openPersistedPanel: setPanelSelection,
    openPersistedStorageFile: openPersistedStorage,
    openPersistedWorkspaceFile: openPersistedWorkspace,
    togglePersistedPanel: togglePersisted,
  });

  const openLivePreview = useCallback(
    (intent: AppFilePreviewIntent): boolean => {
      const norm = normalizeExperimentalFileOpenOptions(intent);
      if (!norm) return false;
      const lineRange = toFilePreviewLineRange(norm.location);
      const opts = intent.viewer === undefined ? undefined : { viewer: intent.viewer };
      if (norm.target.kind === "workspace") {
        if (norm.target.environmentId !== panelEnvId) return false;
        openWorkspaceFile({ lineRange, path: norm.target.path, source: { kind: "working-tree" }, statusLabel: null }, opts);
        return true;
      }
      if (norm.target.kind === "host") {
        if (panelThreadId === null || norm.target.hostId !== panelEnv?.hostId) return false;
        openHostFile({ lineRange, path: norm.target.path }, opts);
        return true;
      }
      if (norm.target.threadId !== panelThreadId) return false;
      openStorageFile({ lineRange, path: norm.target.path }, opts);
      return true;
    },
    [openHostFile, openStorageFile, openWorkspaceFile, panelEnv?.hostId, panelEnvId, panelThreadId],
  );

  const navigationCapabilities = useMemo(
    () => ({ openFilePreview: openLivePreview, openFixedTab: (intent: AppFixedTabOpenIntent) => openAppFixedTabFromDestinations([], intent) }),
    [openLivePreview],
  );

  const resolveMentionLink = useCallback<PromptMentionLinkResolver>(
    (res) => {
      if (res.kind === "thread") return () => navigate(getThreadRoutePath({ projectId: res.projectId ?? projectId, threadId: res.threadId }));
      if (res.kind === "project") return () => navigate(getProjectComposeRoutePath(res.projectId));
      if (res.kind !== "path" || res.entryKind !== "file") return null;
      if (res.source === "thread-storage") {
        return panelThreadId ? () => openLivePreview({ target: { kind: "thread-storage", threadId: panelThreadId, path: res.path }, location: null }) : null;
      }
      return !isProjectless && panelEnvId ? () => openLivePreview({ target: { kind: "workspace", environmentId: panelEnvId, path: res.path }, location: null }) : null;
    },
    [isProjectless, navigate, openLivePreview, panelEnvId, panelThreadId, projectId],
  );

  const openBrowserAndReveal = useCallback(
    (url?: string) => {
      const targetUrl = url ?? "";
      const tab = openTab({ kind: "browser", url: targetUrl });
      if (!targetUrl && tab?.kind === "browser") {
        setAddressFocus((prev) => ({ requestId: (prev?.requestId ?? 0) + 1, tabId: tab.id }));
      }
      openCompactDrawer();
    },
    [openCompactDrawer, openTab],
  );

  const consumeAddressFocus = useCallback((req: BrowserAddressFocusRequest) => {
    setAddressFocus((prev) => (prev?.requestId === req.requestId && prev.tabId === req.tabId ? null : prev));
  }, []);

  const browserIdSet = useMemo(() => new Set(browserTabs.map((t) => t.id)), [browserTabs]);
  useEffect(() => {
    const api = getDesktopBrowserApi();
    if (!api) return;
    if (api.onScopedOpenTab) return api.onScopedOpenTab(({ tabId, url }) => browserIdSet.has(tabId) && openBrowserAndReveal(url));
    return api.onOpenTab(({ url }) => !isRoutePath({ path: url }) && openBrowserAndReveal(url));
  }, [browserIdSet, openBrowserAndReveal]);

  const renderBrowserDeck = useCallback(
    ({ activeBrowserTabId, canHandleBrowserCommands, canShowNativeBrowserView, onNativeFocus }: { activeBrowserTabId: string | null; canHandleBrowserCommands: boolean; canShowNativeBrowserView: boolean; onNativeFocus: () => void }) => {
      const active = browserTabs.find((t) => t.id === activeBrowserTabId);
      if (!active) return null;
      return (
        <LazyBrowserTabDeck
          browserTabs={browserTabs}
          activeBrowserTabId={activeBrowserTabId}
          addressFocusRequest={addressFocus}
          onAddressFocusRequestConsumed={consumeAddressFocus}
          environmentId={active.environmentId}
          canShowNativeBrowserView={canShowNativeBrowserView}
          canHandleBrowserCommands={canHandleBrowserCommands}
          onNativeFocus={onNativeFocus}
          threadId={ROOT_COMPOSE_FIXED_PANEL_STATE_ID}
          onUpdate={updateBrowserTab}
        />
      );
    },
    [addressFocus, browserTabs, consumeAddressFocus, updateBrowserTab],
  );

  const onSelectSearch = useCallback((s: FileSearchSelection) => { selectFileSearchResult(s); openCompactDrawer(); }, [openCompactDrawer, selectFileSearchResult]);
  const onActivateAndReveal = useCallback((id: string) => { activateTab(id); openCompactDrawer(); }, [activateTab, openCompactDrawer]);
  const onOpenNewTab = useCallback(() => { openTab({ kind: "new-tab" }); openCompactDrawer(); setAutoFocusNewTab(true); }, [openCompactDrawer, openTab]);

  useAppCommandHandler("panel.newTab", () => (isFocusedPane ? (onOpenNewTab(), true) : false));
  useAppCommandHandler("file.quickOpen", () => (isFocusedPane ? (onOpenNewTab(), true) : false));
  useAppCommandHandler("panel.reopenClosedTab", () => (isFocusedPane && reopenClosedTab() ? (openCompactDrawer(), true) : false));

  const togglePanel = useCallback(() => (isPanelOpen ? closePanel() : onOpenNewTab()), [closePanel, isPanelOpen, onOpenNewTab]);

  const createEnvTerm = useCreateEnvironmentTerminal();
  const createHostTerm = useCreateTerminal();
  const closeEnvTerm = useCloseEnvironmentTerminal();
  const closeHostTerm = useCloseTerminal();
  const termBusy = createEnvTerm.isPending || createHostTerm.isPending;

  const startTerminal = useCallback(() => {
    if (!canCreateTerminal || !terminalTarget || termBusy) return;
    const placeholder = createNewTabFixedPanelTab();
    const req =
      terminalTarget.kind === "environment"
        ? createEnvTerm.mutateAsync({ environmentId: terminalTarget.environmentId, cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS })
        : createHostTerm.mutateAsync({ cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS, target: terminalTarget });
    void req
      .then((session) => {
        closeTab(placeholder.id);
        setAutoFocusTerminal(true);
        setActiveTerminal(session.id);
        openCompactDrawer();
      })
      .catch(() => undefined);
  }, [canCreateTerminal, closeTab, createEnvTerm, createHostTerm, openCompactDrawer, setActiveTerminal, termBusy, terminalTarget]);

  useAppCommandHandler("terminal.open", () => {
    if (!isFocusedPane || !canCreateTerminal || !terminalTarget || termBusy) return false;
    startTerminal();
    return true;
  });

  const activateTerminal = useCallback((id: string) => { setAutoFocusTerminal(true); setActiveTerminal(id); openCompactDrawer(); }, [openCompactDrawer, setActiveTerminal]);
  const closeTerminal = useCallback(
    (terminalId: string) => {
      if (!terminalTarget) return removeTerminalTab(terminalId);
      const onSuccess = () => removeTerminalTab(terminalId);
      if (terminalTarget.kind === "environment") closeEnvTerm.mutate({ mode: "force", environmentId: terminalTarget.environmentId, terminalId }, { onSuccess });
      else closeHostTerm.mutate({ mode: "force", terminalId }, { onSuccess });
    },
    [closeEnvTerm, closeHostTerm, removeTerminalTab, terminalTarget],
  );

  const handleCloseRequest = useCallback(() => {
    if (!isPanelOpen) return false;
    if (activeTab && isSecondaryFileTab(activeTab)) {
      if (activeTab.kind === "terminal") closeTerminal(activeTab.terminalId);
      else closeTab(activeTab.id);
      return true;
    }
    closePanel();
    return true;
  }, [activeTab, closePanel, closeTab, closeTerminal, isPanelOpen]);

  const [openLinksInAppBrowser] = useOpenLinksInAppBrowserPreference();
  const desktopBrowserAvailable = isDesktopBrowserAvailable();
  const handlePanelLink = useCallback<MarkdownPreviewLinkHandler>(
    ({ href }) => {
      if (panelThreadId === null || resolveUrlOpenTarget({ desktopBrowserAvailable, openLinksInAppBrowser, url: href }) !== "in-app-browser") return false;
      openBrowserAndReveal(href);
      return true;
    },
    [desktopBrowserAvailable, openBrowserAndReveal, openLinksInAppBrowser, panelThreadId],
  );

  const activeTabId = activeTab?.id ?? null;
  const renderTabContent = useCallback(
    (tab: (typeof syncedTabs)[number], pane: SecondaryPanelPaneRenderContext) => (
      <Suspense fallback={null}>
        <LazyPanelTabContent
          activeTabId={activeTabId}
          canCreateTerminal={canCreateTerminal}
          currentProjectId={projectId}
          isPanelOpen={isPanelOpen}
          isPanelPersistedOpen={isPersistedOpen}
          isProjectless={isProjectless}
          onActivateTab={activateTab}
          onAutoFocusNewTabHandled={clearNewTabFocus}
          onAutoFocusTerminalHandled={clearTermFocus}
          onOpenBrowser={openBrowserAndReveal}
          onOpenFileTab={openTab}
          onOpenPanelLink={handlePanelLink}
          onSelectFileSearchResult={onSelectSearch}
          onSelectionAddToChat={onSelectionAddToChat}
          onStartTerminal={startTerminal}
          pane={pane}
          primaryHostId={primaryHostId}
          pluginActions={pluginActions}
          projectSources={projectSources}
          projects={projects}
          rootPanelEnvironmentId={panelEnvId}
          rootPanelThreadId={panelThreadId}
          rootProjectHostId={projectHostId}
          shouldAutoFocusNewTab={autoFocusNewTab}
          shouldAutoFocusTerminal={autoFocusTerminal}
          tab={tab}
          terminalTarget={terminalTarget}
        />
      </Suspense>
    ),
    [activateTab, activeTabId, autoFocusNewTab, autoFocusTerminal, canCreateTerminal, clearNewTabFocus, clearTermFocus, handlePanelLink, isPanelOpen, isPersistedOpen, isProjectless, onSelectSearch, onSelectionAddToChat, openBrowserAndReveal, openTab, panelEnvId, panelThreadId, pluginActions, primaryHostId, projectHostId, projectId, projectSources, projects, startTerminal, terminalTarget],
  );

  const panelTabs = useMemo(
    () =>
      buildSecondaryPanelTabs({
        tabs: syncedTabs,
        pluginActions: slotPanelActions,
        terminalsById,
        activateTab: onActivateAndReveal,
        closeTab,
        activateTerminal,
        closeTerminal,
        renderContent: renderTabContent,
      }),
    [activateTerminal, closeTab, closeTerminal, onActivateAndReveal, renderTabContent, slotPanelActions, syncedTabs, terminalsById],
  );

  const onOpenFilePreview = useCallback(
    (path: string) => openWorkspaceFile({ lineRange: null, path, source: { kind: "working-tree" }, statusLabel: null }),
    [openWorkspaceFile],
  );

  return {
    browserTabs,
    desktopBrowserAvailable,
    isPanelOpen,
    navigationCapabilities,
    openBrowserAndReveal,
    resolveMentionLink,
    handleCloseRequest,
    togglePanel,
    secondaryPanelProps: {
      activeTab,
      canUseGitUi: false,
      environmentId: panelEnvId ?? undefined,
      metadataContent: EMPTY_DETAILS,
      workspaceRootPath: panelEnv?.path ?? (terminalTarget?.kind === "host_path" ? (terminalTarget.cwd ?? undefined) : undefined),
      tabs: panelTabs,
      splitPanelStateId: ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
      renderBrowserDeck,
      isOpen: isPanelOpen,
      fixedTabs: [],
      showConversationCollapseControl: false,
      onClose: closePanel,
      onCollapse: closePanel,
      onTabReorder: reorderTab,
      onOpenNewTab,
      onOpenFilePreview,
      onSelectionAddToChat,
      onPanelFocus: touchPanel,
    },
  };
}
