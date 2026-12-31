import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useNavigate } from "react-router";
import {
  cloudGitEnvironmentId,
  defaultAppSettings,
  EXPERIMENT_TAG,
  isMentionableHiddenThread,
  parkedEnvironmentMessage,
  resolveEnvironmentMergeBaseBranch,
  SIDE_CHAT_PLUGIN_ID,
  type ThreadListEntry,
  type ThreadWithRuntime,
} from "@cloudroom/domain";
import {
  formatEnvironmentDisplay,
  type EnvironmentDisplayHostContext,
} from "@cloudroom/core-ui";
import {
  getRootComposeRoutePath,
  getThreadRoutePath,
  isPromptDraftEmpty,
  isThreadForkable,
  type ThreadRoutePathArgs,
} from "@cloudroom/client-core";
import type {
  TerminalSession,
  TimelineRow,
  TimelineUserConversationRow,
} from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon } from "@cloudroom/shared-ui/icon";
import { CloudDiskNotice } from "@/components/CloudDiskNotice";
import { CloudUsageLimitNotice } from "@/components/CloudUsageLimitNotice";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { ThreadGitActionDialog } from "@/components/dialogs/ThreadGitActionDialog";
import {
  useEnvironmentMergeBase,
  useGitDiffPanel,
} from "@/components/diff/diff-panel-hooks";
import {
  createGitDiffFixedTabDestination,
  GIT_DIFF_FIXED_TAB_REFERENCE,
  resolveGitDiffTabStatus,
} from "@/components/diff/diff-store";
import { HEADER_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import { createFileOpenerOriginalTab } from "@/components/plugin/file-opener-tabs";
import {
  PluginPanelTabContent,
  usePluginPanelActions,
} from "@/components/plugin/PluginPanelActions";
import {
  PluginThreadPanelNavigationProvider,
  usePublishThreadPanelOpener,
} from "@/components/plugin/plugin-thread-panel-navigation";
import { PluginThreadHeaderActions } from "@/components/plugin/PluginThreadHeaderActions";
import { buildSecondaryPanelTabs } from "@/components/right-panel/shell/buildSecondaryPanelTabs";
import {
  LazyBrowserTabDeck,
  LazyHostFilePreviewTabContent,
  LazyNewTabPage,
  LazyThreadStorageFilePreviewTabContent,
  LazyThreadTerminalPanel,
  LazyWorkspaceFilePreviewTabContent,
} from "@/components/right-panel/shell/lazy-chunks";
import type { SecondaryPanelFixedTab } from "@/components/right-panel/shell/panel-shell";
import {
  useFixedPanelTabsStorageMaintenance,
  useReconciledFixedPanelTabsState,
  useRemoveFixedRightTerminalTab,
  useSetFixedRightTerminalActiveTerminal,
  useTouchFixedPanelTabsState,
  useUpdateFixedPanelTabsState,
} from "@/components/right-panel/store/panel-atoms";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import {
  createGitDiffFixedPanelTab,
  createNewTabFixedPanelTab,
  createThreadInfoFixedPanelTab,
  type SecondaryFileFixedPanelTab,
  type ThreadSecondaryPanel as ThreadSecondaryPanelTab,
} from "@/components/right-panel/store/tab-model";
import {
  buildTerminalSyncedSecondaryFileTabs,
  isSecondaryFileTab,
  syncTerminalTabsInFixedPanelState,
} from "@/components/right-panel/store/tab-ops";
import {
  useThreadFileTabs,
  type FileSearchSelection,
} from "@/components/right-panel/store/use-panel-tabs";
import { WorkspaceFileTabIcon } from "@/components/right-panel/tabs/agent-file-edit";
import type { BrowserAddressFocusRequest } from "@/components/right-panel/tabs/browser-tab";
import { BrowserTabLifecycleObserver } from "@/components/right-panel/tabs/browser-visibility";
import {
  createThreadInfoFixedTabDestination,
  THREAD_INFO_FIXED_TAB_REFERENCE,
} from "@/components/right-panel/tabs/thread-info";
import {
  shouldLoadThreadStorageFileList,
  useThreadStorageBrowser,
  useThreadStorageViewer,
} from "@/components/right-panel/tabs/thread-storage";
import { showSubagentBarAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import { NeverStopHeaderPill } from "@/components/thread/NeverStopHeaderPill";
import { ThreadPendingInteractionBanner } from "@/components/thread/pending-interactions/ThreadPendingInteractionBanner";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
} from "@/components/thread/terminal/useThreadTerminalController";
import {
  ThreadActionsMenu,
  type ThreadActionsMenuResponsiveAction,
} from "@/components/thread/ThreadActionsMenu";
import { ThreadShareButton } from "@/components/thread/ThreadShareButton";
import { ThreadProviderContext } from "@/components/thread/thread-provider-context";
import {
  isRunningThreadRuntimeDisplayStatus,
  useThreadTimelineController,
  type ThreadTimelineAddToChatHandler,
  type ThreadTimelineOpenPluginPanelHandler,
} from "@/components/thread/timeline";
import { PendingClaudeSignInRow } from "@/components/thread/timeline/AuthFailureRow";
import { BackgroundCommandBubbles } from "@/components/thread/timeline/BackgroundCommandBubble";
import {
  CloudGithubLoginRow,
  findLatestCloudLoginRowId,
} from "@/components/thread/timeline/CloudLoginRow";
import {
  ThreadOriginMarker,
  type ThreadOrigin,
} from "@/components/thread/timeline/ThreadOriginMarker";
import { ThreadTimelineNavigationProvider } from "@/components/thread/timeline/ThreadTimelineNavigationContext";
import type { HostConnectionNotice } from "@/components/thread/timeline/ThreadTimelineSurface";
import { appToast } from "@/components/ui/app-toast";
import { MarkdownLocalFileContextMenuContext } from "@/components/ui/markdown-link-routing";
import { buildMarkdownPreviewLinkRouting } from "@/components/ui/markdown-message-link-routing";
import { PageShell } from "@/components/ui/page-shell.js";
import { RouteLoadingSkeleton } from "@/components/ui/route-loading-skeleton";
import { hasMissingSession } from "@/components/MissingSessionNotice";
import {
  selectWorkspaceChangedFilesSection,
  type WorkspaceChangedFileSelection,
} from "@/components/workspace/workspace-change-summary";
import { getGitStatusDisplay } from "@/components/workspace/workspace-status";
import { macIsOff } from "@/cloud/cloud-mode";
import { invalidateEnvironmentWorkspaceStateQueries } from "@/hooks/cache-owners/environment-cache-effects";
import { moveThreadDetailBootstrap } from "@/hooks/cache-owners/thread-detail-cache-owner";
import {
  useRequestEnvironmentAction,
  useUpdateEnvironment,
} from "@/hooks/mutations/environment-mutations";
import {
  useCreateThreadQueuedMessage,
  useSendThreadMessage,
} from "@/hooks/mutations/thread-runtime-mutations";
import {
  useArchiveThreadAndChildren,
  useMarkThreadRead,
  useUpdateThread,
} from "@/hooks/mutations/thread-state-mutations";
import {
  useChildThreadPendingAttention,
  type ChildThreadPendingAttentionSource,
} from "@/hooks/queries/child-thread-pending-interactions";
import {
  useCloudLock,
  useCloudroomConnection,
  useCloudroomThread,
  useCloudroomThreadWorkspace,
  useOpenCloudFile,
} from "@/hooks/queries/cloudroom-queries";
import { useConnectionAwareQueryState } from "@/hooks/queries/connection-aware-query-state";
import { useSystemEnvironmentProviders } from "@/hooks/queries/environment-provider-queries";
import {
  getEnvironmentPullRequestFromResponse,
  useEnvironment,
  useEnvironmentPullRequest,
  useEnvironmentWorkStatus,
} from "@/hooks/queries/environment-queries";
import { selectHosts, useHosts } from "@/hooks/queries/host-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import { isTransientReadError } from "@/hooks/queries/query-helpers";
import {
  useSystemConfig,
  useSystemProviderInfo,
} from "@/hooks/queries/system-queries";
import {
  didThreadDetailBootstrapRefreshAfterMount,
  getLatestPendingInteraction,
  isPendingInteractionStateUnknown,
  useChildThreads,
  useProjectThreadSubset,
  useThread,
  useThreadDetailBootstrap,
  useThreadPendingInteractions,
  useThreadQueuedMessages,
  type ProjectThreadSubsetFilters,
} from "@/hooks/queries/thread-queries";
import {
  useCloseThreadTerminal,
  useCreateThreadTerminal,
  useThreadTerminals,
} from "@/hooks/queries/thread-terminal-queries";
import { useCreateThreadInEnvironment } from "@/hooks/useCreateThreadInEnvironment";
import { useForkThreadFromMessage } from "@/hooks/useForkThreadFromMessage";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { useRouteState } from "@/hooks/useRouteState";
import { useThreadReadTracking } from "@/hooks/useThreadReadTracking";
import { SIDE_CHAT_PLUGIN_PANEL_ACTION_ID } from "@/lib/composer/inputs";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";
import { subscribeComposerFocusRequests } from "@/lib/composer/registry";
import {
  findEnvironmentDisplayProvider,
  formatWorkspaceCheckoutDisplay,
  getEnvironmentSummaryChrome,
  isHostAmbiguous,
} from "@/lib/display/workspaces";
import { useOpenLinksInAppBrowserPreference } from "@/lib/links/link-target";
import {
  openUrlByPreference,
  openUrlInExternalBrowser,
  UrlOpenRoutingProvider,
} from "@/lib/links/open-url";
import { getAbsoluteDirname, resolveAbsoluteFilePath } from "@/lib/links/paths";
import { isRoutePath } from "@/lib/links/routes";
import { RoomHttpError } from "@/lib/net/sdk";
import {
  setPerfUiState,
  useSlowRenderSpan,
  useThreadOpenTiming,
  watchPanelOpen,
} from "@/lib/perf";
import { serializePluginPanelParams } from "@/lib/plugins/panel-params";
import {
  isChatCardPluginInteraction,
  isComputerUseRequest,
} from "@/lib/plugins/resolvers";
import { usePluginSlots } from "@/lib/plugins/slots";
import {
  getDesktopBrowserApi,
  getRoomDesktopInfo,
  isDesktopBrowserAvailable,
} from "@/lib/room-desktop";
import { useDesktopBrowserReveal } from "@/lib/shell/desktop-browser";
import {
  AppNavigationHostProvider,
  openAppFixedTabFromDestinations,
  type AppFixedTabOpenIntent,
} from "@/lib/shell/navigation";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { findPane, replacePaneContent } from "@/lib/split/layout";
import { splitLayoutAtom } from "@/lib/split/state";
import { hasThreadAuthFailure } from "@/lib/thread-auth-failure";
import {
  getThreadDisplayTitle,
  hasThreadProvisioningFailure,
} from "@/lib/threads/threads";
import { DefaultPaneContextProvider, usePaneContext } from "./PaneContext";
import { threadPaneContent } from "./splitThreadNavigation";
import { SubagentBar } from "./SubagentBar";
import { ThreadArchiveCommandHandler } from "./ThreadArchiveCommandHandler";
import { ThreadDetailHeader } from "./ThreadDetailHeader";
import { ThreadDetailPromptArea } from "./ThreadDetailPromptArea";
import { ThreadDetailSecondaryContent } from "./ThreadDetailSecondaryContent";
import { ThreadPinCommandHandler } from "./ThreadPinCommandHandler";
import { ThreadRenameCommandHandler } from "./ThreadRenameCommandHandler";
import { isRootThread } from "./threadParentSelectorOptions";
import {
  getActiveFixedSecondaryTab,
  useSetThreadSecondaryPanelSelection,
  useToggleThreadSecondaryPanelSelection,
} from "./threadSecondaryPanelSelection";
import {
  resolveEnvironmentOpenContext,
  resolveThreadWorkspaceOpenPath,
  resolveWorkspaceChangedFileOpenTarget,
} from "./threadWorkspaceOpenPath";
import { useAutoOpenGeneratedImages } from "./useAutoOpenGeneratedImages";
import { useSendSideChatMessageToMain } from "./useSendSideChatMessageToMain";
import { useSentMessageEdit } from "./useSentMessageEdit";
import {
  resolveHostPreviewRootPath,
  useThreadFileAndLinkHandlers,
} from "./useThreadFileAndLinkHandlers";
import { useThreadGitActions } from "./useThreadGitActions";
import { useThreadPullRequestActions } from "./useThreadPullRequestActions";
import {
  useThreadSecondaryPanelDrawerVisibility,
  useThreadSecondaryPanelVisibility,
} from "./useThreadSecondaryPanelVisibility";
import { useThreadUnreadDividerState } from "./useThreadUnreadDividerState";

const EMPTY_PARENTS: readonly ThreadListEntry[] = [];
const EMPTY_FILTERS = {} satisfies ProjectThreadSubsetFilters;
const EMPTY_TERMINALS: readonly TerminalSession[] = [];
const BUG_REPORT_PROMPT =
  "Using the 'feedback' tool you have, report the following thing to David, the founder of Cloudroom... ";

function firstUserRow(
  rows: readonly TimelineRow[],
): TimelineUserConversationRow | null {
  for (const r of rows) {
    if (r.kind === "conversation" && r.role === "user") return r;
    if (r.kind === "turn" && r.children) {
      const hit = firstUserRow(r.children);
      if (hit) return hit;
    }
  }
  return null;
}

function hostNoticeFor(
  thread: ThreadWithRuntime,
  hostName: string | null,
): HostConnectionNotice | null {
  const s = thread.runtime.displayStatus;
  if (s !== "host-reconnecting" && s !== "waiting-for-host") return null;
  const who = hostName ?? "Host";
  return {
    label:
      s === "host-reconnecting"
        ? `${who} disconnected. Waiting for reconnection...`
        : `${who} disconnected`,
    tone: s === "host-reconnecting" ? "pending" : "error",
  };
}

export function ThreadDetailView(
  props: { surface: "page" } | ({ surface: "pane" } & ThreadRoutePathArgs),
) {
  useSlowRenderSpan("thread_detail");
  if (props.surface === "pane") {
    return (
      <ThreadDetailInner projectId={props.projectId} threadId={props.threadId} />
    );
  }
  return <RoutedThreadDetail />;
}

function RoutedThreadDetail() {
  const { projectId, threadId } = useRouteState();
  if (!projectId || !threadId) {
    return (
      <PageShell contentClassName="min-h-full items-center justify-center">
        <p className="py-12 text-center text-sm text-destructive">Not found</p>
      </PageShell>
    );
  }
  return (
    <DefaultPaneContextProvider>
      <ThreadDetailInner projectId={projectId} threadId={threadId} />
    </DefaultPaneContextProvider>
  );
}

function ThreadDetailInner({ projectId, threadId }: ThreadRoutePathArgs) {
  const pane = usePaneContext();
  const isVisible = !pane.isHidden;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setSplitLayout = useSetAtom(splitLayoutAtom);
  const showSubagentBar = useAtomValue(showSubagentBarAtom);

  const [postPaint, setPostPaint] = useState(
    () =>
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function",
  );
  useEffect(() => {
    if (!isVisible || postPaint) return;
    const id = window.requestAnimationFrame(() => setPostPaint(true));
    return () => window.cancelAnimationFrame(id);
  }, [isVisible, postPaint]);

  useFixedPanelTabsStorageMaintenance();
  const systemConfig = useSystemConfig();
  const bootstrap = useThreadDetailBootstrap(threadId, { enabled: isVisible });
  const bootstrapSettled = bootstrap.isSuccess || bootstrap.isError;
  const threadQuery = useThread(threadId, {
    enabled: isVisible && bootstrapSettled,
    refetchOnMount: didThreadDetailBootstrapRefreshAfterMount(bootstrap)
      ? false
      : "always",
  });
  const thread = threadQuery.data;
  const envQuery = useEnvironment(thread?.environmentId, {
    enabled: isVisible && bootstrapSettled,
    staleTime: 5_000,
  });
  const environment = envQuery.data;
  const lock = useCloudLock(thread?.executionTarget);
  const isCloudThread = thread?.executionTarget === "cloud";
  const isCloudGit = !thread?.environmentId && isCloudThread;
  const gitEnvId = isCloudGit
    ? cloudGitEnvironmentId(thread.id)
    : (thread?.environmentId ?? null);

  // Secondary panel & fixed tabs setup.
  const gitDiffStatus = resolveGitDiffTabStatus({
    environmentId: gitEnvId,
    environmentIsGitRepo: isCloudGit ? true : environment?.isGitRepo,
    environmentLoadFailed: envQuery.isError,
    environmentOwnsPath: environment?.managed,
    hasResolvedThread: thread !== undefined,
    threadArchived: thread?.archivedAt != null,
  });
  const canUseGitUi = gitDiffStatus === "eligible";
  const fixedTabs = useMemo(
    () => [
      createThreadInfoFixedPanelTab(),
      ...(gitDiffStatus === "ineligible" ? [] : [createGitDiffFixedPanelTab()]),
    ],
    [gitDiffStatus],
  );
  const panelTabsState = useReconciledFixedPanelTabsState({
    fixedTabs,
    isAuthoritative:
      gitDiffStatus === "eligible" || gitDiffStatus === "ineligible",
    panelStateId: threadId,
    syncThreadId: threadId,
  });
  const persistedOpen = panelTabsState.secondary.isOpen;
  const activeFixedTab = getActiveFixedSecondaryTab({
    fixedPanelTabsState: panelTabsState,
  });
  const openFixedTab = persistedOpen ? activeFixedTab : null;
  const isCompact = useIsCompactViewport();
  const drawerVis = useThreadSecondaryPanelDrawerVisibility({
    isCompactViewport: isCompact,
    threadId,
  });
  const isPanelOpen = isCompact ? drawerVis.isDrawerVisible : persistedOpen;
  const runDeferredQueries = isVisible && (postPaint || isPanelOpen);

  const touchTabs = useTouchFixedPanelTabsState(threadId, threadId);
  const setActiveTerminal = useSetFixedRightTerminalActiveTerminal(
    threadId,
    threadId,
  );
  const removeTerminalTab = useRemoveFixedRightTerminalTab(
    threadId,
    threadId,
    drawerVis.closeDrawer,
  );
  const updateTabsState = useUpdateFixedPanelTabsState(threadId, threadId);
  const setPanelSelection = useSetThreadSecondaryPanelSelection(
    threadId,
    threadId,
  );
  const togglePersistedPanel = useToggleThreadSecondaryPanelSelection(
    threadId,
    threadId,
  );

  const threadState = useConnectionAwareQueryState({
    hasResolvedData: thread !== undefined,
    isFetching: bootstrap.isFetching || threadQuery.isFetching,
    isLoadingError: threadQuery.isLoadingError,
    isRecoverableLoadingError: isTransientReadError(threadQuery.error),
  });
  const threadReady = threadState.status === "ready" && Boolean(thread?.id);

  // Thread hierarchy, interactions, unread state, storage, terminals, timeline.
  const originKind = thread?.originKind ?? null;
  const isSideChat =
    originKind === "fork" && thread?.originPluginId === SIDE_CHAT_PLUGIN_ID;
  const sourceThreadId =
    thread?.sourceThreadId ??
    (thread && originKind ? thread.parentThreadId : null);
  const { data: parentThread } = useThread(thread?.parentThreadId ?? "", {
    enabled: isVisible,
  });
  const { data: sourceThread } = useThread(sourceThreadId ?? "", {
    enabled: isVisible,
  });
  const interactionsQuery = useThreadPendingInteractions(thread?.id ?? "", {
    enabled: isVisible && threadReady,
  });
  const pendingInteractions = interactionsQuery.data ?? [];
  const interactionsLoading = isPendingInteractionStateUnknown(
    interactionsQuery.data,
    interactionsQuery.isFetching,
  );
  const latestInteraction = getLatestPendingInteraction(pendingInteractions);
  const chatCardInteraction =
    latestInteraction?.origin?.kind === "plugin" &&
    isChatCardPluginInteraction(
      latestInteraction.origin.pluginId,
      latestInteraction.origin.rendererId,
    )
      ? latestInteraction
      : null;

  const { data: queuedForEdit = [] } = useThreadQueuedMessages(
    thread?.id ?? "",
    { enabled: isVisible && threadReady },
  );
  const unreadDivider = useThreadUnreadDividerState({
    routeThreadId: threadId,
    thread,
  });

  const [autoFocusTerminal, setAutoFocusTerminal] = useState(false);
  const [autoFocusNewTab, setAutoFocusNewTab] = useState(false);
  const [requestedMergeBaseEnvId, setRequestedMergeBaseEnvId] = useState<
    string | null | undefined
  >(undefined);
  const [browserAddrFocus, setBrowserAddrFocus] =
    useState<BrowserAddressFocusRequest | null>(null);
  const [parentReqThreadId, setParentReqThreadId] = useState<string | null>(
    null,
  );
  const [composerFocusNonce, setComposerFocusNonce] = useState(0);

  const storageViewer = useThreadStorageViewer({
    fileListEnabled:
      isVisible &&
      shouldLoadThreadStorageFileList({
        hasThread: thread !== undefined,
        isSecondaryPanelOpen: isPanelOpen,
        secondaryTabs: panelTabsState.secondary.tabs,
      }),
    threadId,
  });
  const terminalsQuery = useThreadTerminals(threadId, {
    enabled: isVisible && isPanelOpen,
  });
  const fileTabs = useThreadFileTabs({
    panelStateId: threadId,
    syncThreadId: threadId,
    environmentId: thread?.environmentId,
    onCloseLastTab: drawerVis.closeDrawer,
    storageFileExists: storageViewer.checkThreadStorageFileExists,
    storageFiles: storageViewer.threadStorageFiles,
    terminalSessions: terminalsQuery.data?.sessions,
  });
  const { fileOpeners, threadPanelActions } = usePluginSlots();

  const timeline = useThreadTimelineController({
    enabled: isVisible,
    threadId,
  });
  const sendMessage = useSendThreadMessage();
  const createQueuedMessage = useCreateThreadQueuedMessage();
  const requestEnvAction = useRequestEnvironmentAction();
  const markThreadRead = useMarkThreadRead();
  const updateEnv = useUpdateEnvironment();
  const updateThread = useUpdateThread({
    errorMessage: "Failed to assign parent thread.",
  });
  const createTerminal = useCreateThreadTerminal();
  const closeTerminal = useCloseThreadTerminal();
  const cloudConnection = useCloudroomConnection();
  const cloudState = useCloudroomThread(threadId, isCloudThread && isVisible);
  const cloudWorkspace = useCloudroomThreadWorkspace(
    threadId,
    isCloudThread &&
      isVisible &&
      (Boolean(cloudState.data?.sessionId) || macIsOff()),
  );
  const { mutate: openCloudFile } = useOpenCloudFile(threadId);
  const { mutate: archiveThread } = useArchiveThreadAndChildren();
  const setRootComposeProjectId = useSetRootComposeProjectId();

  // Sync terminal tabs with server terminal list.
  const loadedTerminals = terminalsQuery.data?.sessions;
  const terminals = loadedTerminals ?? EMPTY_TERMINALS;
  const terminalsById = useMemo(
    () => new Map(terminals.map((s) => [s.id, s])),
    [terminals],
  );
  const syncedFileTabs = useMemo(
    () =>
      loadedTerminals === undefined
        ? fileTabs.orderedSecondaryFileTabs
        : buildTerminalSyncedSecondaryFileTabs({
            orderedTabs: fileTabs.orderedSecondaryFileTabs,
            terminalSessions: loadedTerminals,
          }),
    [fileTabs.orderedSecondaryFileTabs, loadedTerminals],
  );
  useEffect(() => {
    if (loadedTerminals === undefined) return;
    updateTabsState((state) =>
      syncTerminalTabsInFixedPanelState({ state, terminalSessions: terminals }),
    );
  }, [loadedTerminals, terminals, updateTabsState]);

  // Hosts, providers, child/parent subsets.
  const hostsQuery = useHosts({
    enabled:
      isVisible &&
      bootstrapSettled &&
      thread?.environmentId !== null &&
      thread?.environmentId !== undefined,
  });
  const connectedHosts = useMemo(
    () =>
      new Set(
        (hostsQuery.data ?? [])
          .filter((h) => h.status === "connected")
          .map((h) => h.id),
      ),
    [hostsQuery.data],
  );
  const environmentHostId = environment?.hostId;
  const envHost = useMemo(
    () =>
      environmentHostId
        ? ((hostsQuery.data ?? []).find((h) => h.id === environmentHostId) ??
          null)
        : null,
    [environmentHostId, hostsQuery.data],
  );
  const hasMultipleMachines =
    selectHosts(hostsQuery.data, "persistent").length > 1;
  const ambiguousHost = isHostAmbiguous(
    hasMultipleMachines,
    envHost?.type ?? null,
  )
    ? envHost
    : null;

  const isRoot = isRootThread(thread);
  const loadParents = threadReady && isRoot && parentReqThreadId === thread?.id;
  const parentSubset = useProjectThreadSubset({
    enabled: isVisible && loadParents,
    filters: EMPTY_FILTERS,
    projectId,
  });
  const childSubset = useChildThreads({
    enabled: isVisible && threadReady,
    parentThreadId: thread?.id,
  });

  // Sent-message editing hook.
  const sentEdit = useSentMessageEdit({
    thread,
    cloudConnectionData: cloudConnection.data,
    hasPendingInteraction: latestInteraction !== null,
    isSendPending: sendMessage.isPending,
    isQueueCreatePending: createQueuedMessage.isPending,
    timelineLoading: timeline.timelineLoading,
    timelineRows: timeline.timelineRows,
    queuedMessages: queuedForEdit,
    activeWorkflows: timeline.activeWorkflows,
    activeBackgroundCommands: timeline.activeBackgroundCommands,
  });

  // Git diff panel, secondary panel visibility, and workspace status.
  const cloudDefaultStatus = useEnvironmentWorkStatus(gitEnvId, undefined, {
    enabled: canUseGitUi && isCloudGit && isVisible,
  });
  const defaultMergeBase = isCloudGit
    ? cloudDefaultStatus.data?.outcome === "available"
      ? (cloudDefaultStatus.data.workspace.mergeBase?.mergeBaseBranch ??
        undefined)
      : undefined
    : resolveEnvironmentMergeBaseBranch(environment);

  const gitDiff = useGitDiffPanel({
    activeSecondaryTab: openFixedTab,
    clearActiveFileTabs: fileTabs.clearActiveFileTabs,
    defaultMergeBaseBranch: defaultMergeBase,
    enabled: isVisible,
    environmentId: canUseGitUi ? (gitEnvId ?? undefined) : undefined,
    mergeBaseBranchOptionsEnabled:
      isVisible &&
      requestedMergeBaseEnvId !== undefined &&
      requestedMergeBaseEnvId === (thread?.environmentId ?? null),
    setThreadSecondaryPanel: setPanelSelection,
    threadId,
  });

  const panelVis = useThreadSecondaryPanelVisibility({
    closePersistedPanel: gitDiff.closeThreadSecondaryPanel,
    drawerVisibility: drawerVis,
    isPersistedOpen: persistedOpen,
    isCompactViewport: isCompact,
    openPersistedCommitDiff: gitDiff.openCommitDiff,
    openPersistedDiffFile: gitDiff.openDiffFile,
    openPersistedDiffPanel: gitDiff.openThreadDiffPanel,
    openPersistedHostFile: useCallback(
      (file, opts) =>
        fileTabs.openTab({ kind: "host-file-preview", tab: file }, opts),
      [fileTabs],
    ),
    openPersistedPanel: setPanelSelection,
    openPersistedStorageFile: useCallback(
      (file, opts) =>
        fileTabs.openTab(
          { kind: "thread-storage-file-preview", tab: file },
          opts,
        ),
      [fileTabs],
    ),
    openPersistedWorkspaceFile: useCallback(
      (file, opts) =>
        fileTabs.openTab({ kind: "workspace-file-preview", tab: file }, opts),
      [fileTabs],
    ),
    togglePersistedPanel: togglePersistedPanel,
  });

  const panelSnapRef = useRef({
    open: isPanelOpen,
    state: panelTabsState.secondary,
  });
  useEffect(() => {
    panelSnapRef.current = { open: isPanelOpen, state: panelTabsState.secondary };
  });
  const toggleSecondaryPanel = useCallback(() => {
    if (!panelSnapRef.current.open) {
      watchPanelOpen(threadId, () => {
        const { open, state } = panelSnapRef.current;
        return open
          ? null
          : JSON.stringify({ ...state, tabs: state.tabs.map((t) => t.kind) });
      });
    }
    panelVis.togglePanel();
  }, [panelVis, threadId]);

  const fixedDestinations = useMemo(
    () => [
      createThreadInfoFixedTabDestination(() =>
        panelVis.openPanel("thread-info"),
      ),
      createGitDiffFixedTabDestination({
        eligible: canUseGitUi,
        openCommit: panelVis.openCommitDiff,
        openFile: panelVis.openDiffFile,
        openOrdinary: panelVis.openDiffPanel,
      }),
    ],
    [canUseGitUi, panelVis],
  );
  const openFixedTabIntent = useCallback(
    (intent: AppFixedTabOpenIntent) =>
      openAppFixedTabFromDestinations(fixedDestinations, intent),
    [fixedDestinations],
  );
  const openSecondaryPanel = useCallback(
    (panel: ThreadSecondaryPanelTab) =>
      openFixedTabIntent({
        surface: { kind: "current" },
        tab:
          panel === "git-diff"
            ? GIT_DIFF_FIXED_TAB_REFERENCE
            : THREAD_INFO_FIXED_TAB_REFERENCE,
      }),
    [openFixedTabIntent],
  );
  const openDiffPanel = useCallback(
    () =>
      openFixedTabIntent({
        surface: { kind: "current" },
        tab: GIT_DIFF_FIXED_TAB_REFERENCE,
      }),
    [openFixedTabIntent],
  );
  const openDiffFile = useCallback(
    (path: string) =>
      openFixedTabIntent({
        surface: { kind: "current" },
        tab: GIT_DIFF_FIXED_TAB_REFERENCE,
        target: { kind: "file", path },
      }),
    [openFixedTabIntent],
  );
  const openCommitDiff = useCallback(
    (sha: string) =>
      openFixedTabIntent({
        surface: { kind: "current" },
        tab: GIT_DIFF_FIXED_TAB_REFERENCE,
        target: { kind: "commit", sha },
      }),
    [openFixedTabIntent],
  );

  // Browser tab deck & URL routing.
  const [openInAppBrowser] = useOpenLinksInAppBrowserPreference();
  const canUseAppBrowser = isDesktopBrowserAvailable();
  const browserTabIds = useMemo(
    () => new Set(fileTabs.browserTabs.map((t) => t.id)),
    [fileTabs.browserTabs],
  );
  const openBrowserAndReveal = useCallback(
    (url?: string) => {
      const href = url && URL.canParse(url) ? new URL(url).href : null;
      const existing = fileTabs.browserTabs.find((t) => t.url === href);
      if (existing) {
        fileTabs.activateTab(existing.id);
      } else {
        const nextUrl = url ?? "";
        const tab = fileTabs.openTab({ kind: "browser", url: nextUrl });
        if (nextUrl.length === 0 && tab?.kind === "browser") {
          setBrowserAddrFocus((cur) => ({
            requestId: (cur?.requestId ?? 0) + 1,
            tabId: tab.id,
          }));
        }
      }
      panelVis.openCompactDrawer();
    },
    [fileTabs, panelVis],
  );
  const handleOpenUrl = useCallback(
    (url: string) =>
      openUrlByPreference({
        desktopBrowserAvailable: canUseAppBrowser,
        openExternalBrowser: openUrlInExternalBrowser,
        openInAppBrowser: openBrowserAndReveal,
        openLinksInAppBrowser: openInAppBrowser,
        url,
      }),
    [canUseAppBrowser, openBrowserAndReveal, openInAppBrowser],
  );
  const activateTabAndReveal = useCallback(
    (id: string) => {
      fileTabs.activateTab(id);
      panelVis.openCompactDrawer();
    },
    [fileTabs, panelVis],
  );
  useDesktopBrowserReveal({
    threadId,
    isFocused: pane.isFocused,
    browserTabs: fileTabs.browserTabs,
    activateTab: activateTabAndReveal,
  });
  useEffect(() => {
    const api = getDesktopBrowserApi();
    if (!api) return;
    if (api.onScopedOpenTab) {
      return api.onScopedOpenTab(({ tabId, url }) => {
        if (browserTabIds.has(tabId)) handleOpenUrl(url);
      });
    }
    return api.onOpenTab(({ url }) => {
      if (!isRoutePath({ path: url })) handleOpenUrl(url);
    });
  }, [browserTabIds, handleOpenUrl]);

  const openPluginPanel = useCallback<ThreadTimelineOpenPluginPanelHandler>(
    ({ pluginId, actionId, title, params }) => {
      const action = threadPanelActions.find(
        (c) => c.pluginId === pluginId && c.id === actionId,
      );
      if (!action) return false;
      let paramsJson: string | null;
      try {
        paramsJson = serializePluginPanelParams(params);
      } catch (error) {
        console.warn(
          `[plugin:${pluginId}] messageDirective openThreadPanel params are invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
      fileTabs.openPluginPanel({
        pluginId,
        actionId,
        title: title ?? action.title,
        paramsJson,
      });
      panelVis.openCompactDrawer();
      return true;
    },
    [fileTabs, panelVis, threadPanelActions],
  );
  usePublishThreadPanelOpener(openPluginPanel, pane.isFocused);

  // Open targets & file/link handlers.
  const { isLocalDaemonHost } = useHostDaemon();
  const envIsLocal = environment ? isLocalDaemonHost(environment.hostId) : false;
  const openContext = resolveEnvironmentOpenContext({
    environment,
    serverOrigin: window.location.origin,
    threadEnvironmentIsLocal: envIsLocal,
  });
  const openTargets = useLocalOpenTargets({
    enabled: isVisible && openContext !== null,
    ...(openContext ? { openContext } : {}),
  });
  const timelineWorkspaceRoot =
    environment?.path ?? cloudWorkspace.data?.path ?? undefined;

  const links = useThreadFileAndLinkHandlers({
    thread,
    threadId,
    projectId,
    environment,
    isCloudThread,
    hostFileLinksAvailable: isCloudThread || Boolean(thread?.environmentId),
    threadStorageRootPath: storageViewer.threadStorageRootPath,
    workspacePreviewRootPath: environment?.path ?? null,
    timelineWorkspaceRootPath: timelineWorkspaceRoot,
    activeHostFileLineRange: fileTabs.activeHostFileLineRange,
    refetchThreadStorageFiles: storageViewer.refetchThreadStorageFiles,
    directoryOpenTargets: openTargets.directoryOpenTargets,
    fileOpenTargets: openTargets.fileOpenTargets,
    canOpenPreferredFileTarget: openTargets.canOpenPreferredFileTarget,
    canRevealInFinder: openTargets.canRevealInFinder,
    openPathInDirectoryTarget: openTargets.openPathInDirectoryTarget,
    openPathInFileTarget: openTargets.openPathInFileTarget,
    openPathInPreferredFileTarget: openTargets.openPathInPreferredFileTarget,
    revealPathInFinder: openTargets.revealPathInFinder,
    openWorkspaceFile: panelVis.openWorkspaceFile,
    openStorageFile: panelVis.openStorageFile,
    openHostFile: panelVis.openHostFile,
    openSecondaryPanelDiffFile: openDiffFile,
    openTimelinePluginPanel: openPluginPanel,
    openUrlByPreference: handleOpenUrl,
    navigate,
    navigateInPane: pane.navigateInPane,
    pluginFileOpeners: fileOpeners,
  });

  useAutoOpenGeneratedImages({
    enabled: pane.isFocused && !isCompact,
    isThreadStatusFresh:
      bootstrapSettled &&
      !bootstrap.isFetching &&
      !threadQuery.isFetching &&
      !threadQuery.isPlaceholderData,
    openImage: links.autoOpenImage,
    rows: timeline.timelineLoading ? null : timeline.timelineRows,
    threadId,
    threadStatus: thread?.runtime.displayStatus ?? null,
    workspaceRootPath: timelineWorkspaceRoot ?? null,
  });

  // Terminal & panel commands.
  const canCreateTerminal =
    isCloudThread ||
    (thread?.environmentId != null &&
      environment?.status === "ready" &&
      connectedHosts.has(environment.hostId));

  const openNewTab = useCallback(() => {
    fileTabs.openTab({ kind: "new-tab" });
    panelVis.openCompactDrawer();
    setAutoFocusNewTab(true);
  }, [fileTabs, panelVis]);

  const startTerminal = useCallback(() => {
    if (!canCreateTerminal || createTerminal.isPending || !threadId) return;
    const placeholderTab = createNewTabFixedPanelTab();
    void createTerminal
      .mutateAsync({
        threadId,
        cols: DEFAULT_TERMINAL_COLS,
        rows: DEFAULT_TERMINAL_ROWS,
      })
      .then((session) => {
        fileTabs.closeTab(placeholderTab.id);
        setAutoFocusTerminal(true);
        setActiveTerminal(session.id);
        panelVis.openCompactDrawer();
      })
      .catch(() => undefined);
  }, [
    canCreateTerminal,
    createTerminal,
    fileTabs,
    panelVis,
    setActiveTerminal,
    threadId,
  ]);

  const closeTerminalTab = useCallback(
    (terminalId: string) => {
      if (!threadId) {
        removeTerminalTab(terminalId);
        return;
      }
      closeTerminal.mutate(
        { mode: "force", threadId, terminalId },
        { onSuccess: () => removeTerminalTab(terminalId) },
      );
    },
    [closeTerminal, removeTerminalTab, threadId],
  );

  const handleClosePanelOrTab = useCallback(() => {
    if (!isPanelOpen) return false;
    if (activeFixedTab && isSecondaryFileTab(activeFixedTab)) {
      if (activeFixedTab.kind === "terminal") {
        closeTerminalTab(activeFixedTab.terminalId);
      } else {
        fileTabs.closeTab(activeFixedTab.id);
      }
      return true;
    }
    panelVis.closePanel();
    return true;
  }, [activeFixedTab, closeTerminalTab, fileTabs, isPanelOpen, panelVis]);

  const workspaceOpenPath = resolveThreadWorkspaceOpenPath({
    canOpenWorkspace: openTargets.canOpenPreferredDirectoryTarget,
    environment,
    hasWorkspaceOpenTargets: openTargets.directoryOpenTargets.length > 0,
  });

  useAppCommandHandler("panel.newTab", () => {
    if (!pane.isFocused) return false;
    openNewTab();
    return true;
  });
  useAppCommandHandler("panel.reopenClosedTab", () => {
    if (!pane.isFocused || !fileTabs.reopenClosedTab()) return false;
    panelVis.openCompactDrawer();
    return true;
  });
  useAppCommandHandler("file.quickOpen", () => {
    if (!pane.isFocused) return false;
    openNewTab();
    return true;
  });
  useAppCommandHandler("terminal.open", () => {
    if (!pane.isFocused || !canCreateTerminal || createTerminal.isPending) {
      return false;
    }
    startTerminal();
    return true;
  });
  useAppCommandHandler("panel.toggle", () => {
    if (!pane.isFocused) return false;
    toggleSecondaryPanel();
    return true;
  });
  useAppCommandHandler("panel.close", () =>
    pane.isFocused ? handleClosePanelOrTab() : false,
  );
  useAppCommandHandler("diff.toggle", () => {
    if (!pane.isFocused || !canUseGitUi) return false;
    if (isPanelOpen && activeFixedTab?.kind === "git-diff") panelVis.closePanel();
    else openDiffPanel();
    return true;
  });
  useAppCommandHandler("workspace.openPreferred", () => {
    if (!pane.isFocused) return false;
    if (fileTabs.activeWorkspaceFilePath && links.openFileInEditor) {
      links.openFileInEditor(fileTabs.activeWorkspaceFilePath);
      return true;
    }
    if (fileTabs.activeHostFilePath && links.openHostFileInEditor) {
      links.openHostFileInEditor(fileTabs.activeHostFilePath);
      return true;
    }
    if (fileTabs.activeStorageFilePath && links.openStorageFileInEditor) {
      links.openStorageFileInEditor(fileTabs.activeStorageFilePath);
      return true;
    }
    if (workspaceOpenPath && openTargets.preferredDirectoryTarget) {
      void openTargets.openPathInPreferredDirectoryTarget({
        lineNumber: null,
        path: workspaceOpenPath,
      });
      return true;
    }
    return false;
  });

  useEffect(() => {
    if (!pane.isFocused) return;
    const info = getRoomDesktopInfo();
    if (!info || info.onAppCommand || !info.onOpenNewTab) return;
    return info.onOpenNewTab(openNewTab);
  }, [openNewTab, pane.isFocused]);
  useEffect(() => {
    if (!pane.isFocused) return;
    return getRoomDesktopInfo()?.onCloseWindowRequest?.(handleClosePanelOrTab);
  }, [handleClosePanelOrTab, pane.isFocused]);

  // Workspace git status + PR actions.
  const cloudRunning =
    isCloudGit &&
    thread !== undefined &&
    isRunningThreadRuntimeDisplayStatus(thread.runtime.displayStatus);
  const cloudAwake = isCloudGit && cloudState.data?.awake === true;
  const workStatusQuery = useEnvironmentWorkStatus(
    gitEnvId,
    isCloudGit ? gitDiff.selectedMergeBaseBranch : gitDiff.requestedMergeBaseBranch,
    {
      enabled:
        canUseGitUi && (environment !== undefined || isCloudGit) && runDeferredQueries,
      refetchInterval:
        isVisible && isCloudGit && cloudAwake && cloudRunning ? 10_000 : false,
    },
  );
  const workStatusData = workStatusQuery.error ? undefined : workStatusQuery.data;
  const workspaceStatus =
    workStatusData?.outcome === "available"
      ? workStatusData.workspace
      : undefined;
  const workspaceUnavailable =
    workStatusData?.outcome === "unavailable" ? workStatusData.failure : undefined;

  const prQuery = useEnvironmentPullRequest(thread?.environmentId, {
    enabled: canUseGitUi && environment !== undefined && runDeferredQueries,
  });
  const pullRequest = getEnvironmentPullRequestFromResponse(prQuery.data);
  const prActions = useThreadPullRequestActions({
    threadId: thread?.id,
    environmentId: thread?.environmentId,
    pullRequest,
    requestAction: requestEnvAction,
  });

  // Refresh workspace status on thread entry, focus, turn end, panel open, or cloud wake.
  const activeGitEnv = canUseGitUi && isVisible ? gitEnvId : null;
  const gitRefreshRef = useRef({
    env: activeGitEnv,
    focused: pane.isFocused,
    running: cloudRunning,
    panelOpen: isPanelOpen,
    awake: cloudAwake,
  });
  useEffect(() => {
    const prev = gitRefreshRef.current;
    gitRefreshRef.current = {
      env: activeGitEnv,
      focused: pane.isFocused,
      running: cloudRunning,
      panelOpen: isPanelOpen,
      awake: cloudAwake,
    };
    const shouldRefresh =
      activeGitEnv !== null &&
      (prev.env !== activeGitEnv ||
        (!prev.focused && pane.isFocused) ||
        (isCloudGit &&
          ((prev.running && !cloudRunning) ||
            (!prev.panelOpen && isPanelOpen) ||
            (!prev.awake && cloudAwake))));
    if (shouldRefresh) {
      invalidateEnvironmentWorkspaceStateQueries({
        environmentId: activeGitEnv,
        queryClient,
      });
    }
  }, [
    activeGitEnv,
    cloudAwake,
    cloudRunning,
    isCloudGit,
    isPanelOpen,
    pane.isFocused,
    queryClient,
  ]);

  // Project move sync & telemetry / read tracking.
  const liveProjectId =
    bootstrapSettled &&
    thread &&
    !threadQuery.isPlaceholderData &&
    !threadQuery.isFetching
      ? thread.projectId
      : null;
  const bootProjectId = bootstrap.data?.projectId;
  useEffect(() => {
    if (liveProjectId && bootProjectId && bootProjectId !== liveProjectId) {
      moveThreadDetailBootstrap({
        projectId: liveProjectId,
        queryClient,
        threadId,
      });
    }
  }, [bootProjectId, liveProjectId, queryClient, threadId]);
  useEffect(() => {
    if (!liveProjectId || liveProjectId === projectId) return;
    setSplitLayout((layout) => {
      const p = layout && findPane(layout.root, pane.paneId);
      if (
        !layout ||
        p?.content.kind !== "thread" ||
        p.content.threadId !== threadId
      ) {
        return layout;
      }
      return {
        ...replacePaneContent(
          layout,
          pane.paneId,
          threadPaneContent({ projectId: liveProjectId, threadId }),
        ),
        focusedPaneId: layout.focusedPaneId,
      };
    });
  }, [liveProjectId, pane.paneId, projectId, setSplitLayout, threadId]);

  const isTimelinePending =
    timeline.timelineLoading && timeline.timelineRows.length === 0;
  useThreadOpenTiming(threadId, thread !== undefined && !isTimelinePending, isVisible);
  useEffect(() => {
    if (isVisible) {
      setPerfUiState({
        panel: isPanelOpen ? (openFixedTab?.kind ?? "open") : "none",
      });
    }
  }, [isPanelOpen, isVisible, openFixedTab?.kind]);
  useThreadReadTracking({ active: isVisible, markThreadRead, thread });

  // Draft quotes, bug report, side-chat send, fork, provider context.
  const draftAccessor = useMemo(
    () =>
      getPromptDraftAccessor({
        kind: "thread",
        projectId: thread?.projectId ?? projectId,
        threadId: thread?.id ?? "",
      }),
    [projectId, thread?.id, thread?.projectId],
  );
  useEffect(
    () =>
      subscribeComposerFocusRequests(draftAccessor.storageKey, () =>
        setComposerFocusNonce((n) => n + 1),
      ),
    [draftAccessor.storageKey],
  );
  const addSelectionToChat = useCallback<ThreadTimelineAddToChatHandler>(
    (text, attachments, source) => {
      if (isCompact && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      draftAccessor.addQuote(text, attachments, source);
      setComposerFocusNonce((n) => n + 1);
    },
    [draftAccessor, isCompact],
  );
  // Feedback #116: fill this composer when empty, else open new thread with bug-report prompt.
  const reportBug = useCallback(() => {
    void fetchWithAppSurface("/api/v1/cloudroom/bug-report-clicked", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).catch(() => {});
    if (!lock && isPromptDraftEmpty(draftAccessor.getCurrent())) {
      draftAccessor.setDraft({
        text: BUG_REPORT_PROMPT,
        mentions: [],
        attachments: [],
      });
      setComposerFocusNonce((n) => n + 1);
      return;
    }
    void navigate(getRootComposeRoutePath(), {
      state: {
        focusPrompt: true,
        initialPrompt: BUG_REPORT_PROMPT,
        replaceInitialPrompt: true,
      },
    });
  }, [draftAccessor, lock, navigate]);

  const sendToMain = useSendSideChatMessageToMain({
    createQueuedMessage,
    isSideChatThread: isSideChat,
    threadId: thread?.id,
    threadSourceThreadId: sourceThreadId,
  });
  const forkMessage = useForkThreadFromMessage({ sourceThread: thread ?? null });
  const providerInfo = useSystemProviderInfo(
    thread?.environmentId
      ? {
          enabled: true,
          environmentId: thread.environmentId,
          providerId: thread.providerId,
        }
      : { enabled: thread !== undefined, providerId: thread?.providerId },
  );
  const providerCtx = useMemo(
    () => ({
      providerId: thread?.providerId ?? null,
      pluginId: providerInfo?.pluginId ?? null,
    }),
    [providerInfo?.pluginId, thread?.providerId],
  );

  const isForkable = isThreadForkable(thread ?? null);
  const pluginPanelActions = usePluginPanelActions({
    forkAvailable: isForkable,
    openPluginPanel: fileTabs.openPluginPanel,
    threadId,
  });
  const sideChatAction = pluginPanelActions.find(
    (a) =>
      a.id ===
      `plugin-action:${SIDE_CHAT_PLUGIN_ID}:${SIDE_CHAT_PLUGIN_PANEL_ACTION_ID}`,
  );
  const [convoCollapsed, setConvoCollapsed] = useAtom(
    getThreadConversationCollapsedAtom(threadId),
  );
  const storageBrowser = useThreadStorageBrowser({
    files: storageViewer.threadStorageFiles?.files,
    onSelectPath: (path) => panelVis.openStorageFile({ lineRange: null, path }),
    selectedPath: fileTabs.activeStorageFilePath,
  });
  const { providers: envProviders } = useSystemEnvironmentProviders();
  const { providers: machineProviders } = useSystemMachineProviders();
  const mergeBase = useEnvironmentMergeBase({
    environment,
    selectedMergeBaseBranch: gitDiff.selectedMergeBaseBranch,
    setSelectedMergeBaseBranch: gitDiff.setSelectedMergeBaseBranch,
    thread,
    updateEnvironment: updateEnv,
    workspaceStatus,
  });
  const gitActions = useThreadGitActions({
    environment,
    requestEnvironmentAction: requestEnvAction,
    thread,
    workspaceStatus,
  });
  const createInEnv = useCreateThreadInEnvironment({
    projectId,
    environmentId: thread?.environmentId ?? "",
  });

  const handleChangedFileClick = useCallback(
    (selection: WorkspaceChangedFileSelection) => {
      const target = resolveWorkspaceChangedFileOpenTarget(selection);
      if (target.kind === "preview" && !isCloudGit) {
        panelVis.openWorkspaceFile({
          lineRange: null,
          path: selection.file.path,
          source: target.source,
          statusLabel: target.statusLabel,
        });
      } else {
        openDiffFile(selection.file.path);
      }
    },
    [isCloudGit, openDiffFile, panelVis],
  );

  // Free Cloud limit exhausted before start (David, 2026-11-26): archive empty Cloud thread, move prompt Local.
  const waitsToStart =
    isCloudThread &&
    !cloudState.data?.sessionId &&
    (cloudState.data?.pendingDelivery ?? 0) > 0;
  const fullDisk =
    isCloudThread &&
    thread?.archivedAt === null &&
    !cloudState.data?.usageLimit &&
    cloudState.data?.disk?.paused
      ? cloudState.data.disk
      : null;
  const runFirstLocally = useCallback(() => {
    if (!thread) return;
    const text =
      sentEdit.displayedTimelineRows.find(
        (r) => r.kind === "conversation" && r.role === "user",
      )?.text ?? "";
    archiveThread({ id: thread.id });
    setRootComposeProjectId(thread.projectId);
    void navigate(getRootComposeRoutePath(), {
      state: {
        focusPrompt: true,
        executionTarget: "local",
        ...(text ? { initialPrompt: text, replaceInitialPrompt: true } : {}),
      },
    });
    appToast.success(
      "Moved to a new Local thread. Press Send to run it. The Cloud thread is archived.",
    );
  }, [
    archiveThread,
    navigate,
    sentEdit.displayedTimelineRows,
    setRootComposeProjectId,
    thread,
  ]);

  const pendingChildSources = useMemo<readonly ChildThreadPendingAttentionSource[]>(
    () =>
      (childSubset.data ?? [])
        .filter((e) => e.originKind === null && e.hasPendingInteraction)
        .map((e) => ({
          id: e.id,
          title: getThreadDisplayTitle(e),
          href: getThreadRoutePath({ projectId: e.projectId, threadId: e.id }),
          hasPendingInteraction: true,
        })),
    [childSubset.data],
  );
  const childPendingInteractions = useChildThreadPendingAttention(
    pendingChildSources,
    { enabled: isVisible },
  );

  const threadOrigin = useMemo<ThreadOrigin | null>(() => {
    const relatedId =
      originKind !== null ? sourceThreadId : thread?.parentThreadId;
    if (!thread || !relatedId) return null;
    if (
      timeline.hasOlderTimelineRows ||
      isTimelinePending ||
      firstUserRow(timeline.timelineRows)?.senderThreadId === relatedId
    ) {
      return null;
    }
    const relationship = isSideChat
      ? "side-chat"
      : originKind === "fork"
        ? "fork"
        : "parent";
    const related = relationship === "parent" ? parentThread : sourceThread;
    const href = getThreadRoutePath({
      projectId: related?.projectId ?? thread.projectId,
      threadId: relatedId,
    });
    if (!related) {
      return { title: relatedId.slice(0, 8), href, relationship };
    }
    if (
      related.archivedAt !== null ||
      related.deletedAt !== null ||
      (relationship !== "parent" && related.projectId !== thread.projectId)
    ) {
      return null;
    }
    return { title: getThreadDisplayTitle(related), href, relationship };
  }, [
    isSideChat,
    isTimelinePending,
    originKind,
    parentThread,
    sourceThread,
    sourceThreadId,
    thread,
    timeline.hasOlderTimelineRows,
    timeline.timelineRows,
  ]);

  const renderBrowserDeck = useCallback(
    ({
      canHandleBrowserCommands,
      canShowNativeBrowserView,
      onNativeFocus,
      activeBrowserTabId,
    }: {
      canHandleBrowserCommands?: boolean;
      canShowNativeBrowserView: boolean;
      onNativeFocus?: () => void;
      activeBrowserTabId?: string | null;
    }) => {
      if (!thread?.id) return null;
      return (
        <LazyBrowserTabDeck
          browserTabs={fileTabs.browserTabs}
          activeBrowserTabId={
            activeBrowserTabId === undefined
              ? (fileTabs.activeBrowserTab?.id ?? null)
              : activeBrowserTabId
          }
          addressFocusRequest={browserAddrFocus}
          onAddressFocusRequestConsumed={(req) =>
            setBrowserAddrFocus((cur) =>
              cur?.requestId === req.requestId && cur.tabId === req.tabId
                ? null
                : cur,
            )
          }
          environmentId={thread.environmentId ?? null}
          canShowNativeBrowserView={canShowNativeBrowserView}
          canHandleBrowserCommands={canHandleBrowserCommands}
          canPublish
          onNativeFocus={onNativeFocus}
          threadId={thread.id}
          onUpdate={fileTabs.updateBrowserTab}
        />
      );
    },
    [browserAddrFocus, fileTabs, thread],
  );

  // Loading & error gates.
  if (threadState.status === "loading") {
    return isVisible ? (
      <RouteLoadingSkeleton isBoundedPane={pane.isBoundedPane} />
    ) : null;
  }
  if (!thread) {
    if (!isVisible) return null;
    const body =
      threadQuery.error instanceof RoomHttpError
        ? (threadQuery.error.body as {
            message?: unknown;
            error?: { code?: unknown };
          } | null)
        : null;
    const needsMac = body?.error?.code === "needs_mac" ? body.message : null;
    return (
      <PageShell contentClassName="min-h-full items-center justify-center">
        <p className="py-12 text-center text-sm text-destructive">
          {typeof needsMac === "string"
            ? needsMac
            : threadQuery.error
              ? "Failed to load thread."
              : "Not found"}
        </p>
      </PageShell>
    );
  }

  // Derived view-model values for ready thread.
  const envDisplayHost: EnvironmentDisplayHostContext = {
    locality: envIsLocal ? "local" : "remote",
    identity: ambiguousHost
      ? {
          name: ambiguousHost.name,
          connected: ambiguousHost.status === "connected",
        }
      : null,
  };
  const envProviderLookup = findEnvironmentDisplayProvider(
    envProviders,
    environment?.environmentProviderId ?? null,
  );
  const envDisplay = environment
    ? formatEnvironmentDisplay({
        environment,
        host: envDisplayHost,
        providerLookup: envProviderLookup,
      })
    : undefined;
  const envChrome = envDisplay
    ? getEnvironmentSummaryChrome({
        display: envDisplay,
        providerLookup: envProviderLookup,
        environmentName: environment?.name ?? null,
        hasMultipleMachines,
        host: envHost,
        machineProviders,
        isWorktree: environment?.isWorktree,
      })
    : undefined;

  const isEnvRebuildable =
    environment?.environmentProviderId != null &&
    environment.environmentProviderSelection !== null;
  const envGoneStatus =
    environment?.status === "destroyed" && !isEnvRebuildable
      ? environment.status
      : null;
  const changedFiles = selectWorkspaceChangedFilesSection(workspaceStatus);
  const workingTreeFiles =
    changedFiles && changedFiles.kind !== "committed" ? changedFiles : null;
  const providerAuthFailed =
    thread.status === "error" && hasThreadAuthFailure(timeline.timelineRows);
  const sessionMissing = hasMissingSession(thread, timeline.timelineRows);

  // Responsive header menu actions (Open in + Git + mobile Report a bug).
  const openTargetsList =
    workspaceOpenPath && openTargets.preferredDirectoryTarget
      ? [
          openTargets.preferredDirectoryTarget,
          ...openTargets.directoryOpenTargets.filter(
            (t) => t.id !== openTargets.preferredDirectoryTarget!.id,
          ),
        ].map((target) => ({
          icon: "FolderOpen" as const,
          label: target.label,
          onSelect: async () => {
            if (target.id === openTargets.preferredDirectoryTarget?.id) {
              await openTargets.openPathInPreferredDirectoryTarget({
                lineNumber: null,
                path: workspaceOpenPath,
              });
            } else {
              await openTargets.openPathInDirectoryTarget({
                lineNumber: null,
                path: workspaceOpenPath,
                rememberTarget: true,
                targetId: target.id,
              });
            }
          },
        }))
      : [];
  const [preferredOpen, ...otherOpens] = openTargetsList;
  const responsiveActions: ThreadActionsMenuResponsiveAction[] = [
    ...(preferredOpen
      ? [
          { ...preferredOpen, label: `Open in ${preferredOpen.label}` },
          ...(otherOpens.length > 0
            ? [{ icon: "FolderOpen" as const, label: "Open in", children: otherOpens }]
            : []),
        ]
      : []),
    ...gitActions.threadHeaderGitActions.map((a) => ({
      icon: "GitBranch" as const,
      label: a.label,
      onSelect: () => gitActions.threadGitActionDialog.onOpen(a.target),
    })),
    ...(isCompact
      ? [{ icon: "Bug" as const, label: "Report a bug", onSelect: reportBug }]
      : []),
  ];

  const startSideChat =
    isSideChat || isCompact || lock ? undefined : sideChatAction?.onSelect;

  const fixedPanelButtons: readonly SecondaryPanelFixedTab[] = fixedTabs.map(
    (tab) =>
      tab.kind === "thread-info"
        ? {
            ariaLabel: "Show thread info panel",
            label: "Info",
            leadingVisual: <Icon name="Info" />,
            onSelect: () => {
              fileTabs.clearActiveFileTabs();
              openSecondaryPanel("thread-info");
            },
            tab,
            title: "Thread info",
          }
        : {
            ariaLabel: "Show diff panel",
            label: "Diff",
            leadingVisual: <Icon name="FileDiff" />,
            onSelect: () => {
              fileTabs.clearActiveFileTabs();
              openSecondaryPanel("git-diff");
            },
            tab,
            title: "Diff",
          },
  );

  const renderTabContent = (tab: SecondaryFileFixedPanelTab): ReactNode => {
    switch (tab.kind) {
      case "browser":
        return null;
      case "terminal":
        return (
          <LazyThreadTerminalPanel
            autoFocus={
              isVisible &&
              tab.id === (activeFixedTab?.id ?? null) &&
              autoFocusTerminal
            }
            isPanelOpen={isPanelOpen}
            isPanelPersistedOpen={persistedOpen}
            onAutoFocusHandled={() => setAutoFocusTerminal(false)}
            onOpenLink={links.openTimelineLink}
            onSelectionAddToChat={addSelectionToChat}
            syncThreadId={thread.id}
            target={{ kind: "thread", threadId: thread.id }}
            terminalId={tab.terminalId}
          />
        );
      case "new-tab":
        return (
          <LazyNewTabPage
            autoFocus={
              isVisible &&
              tab.id === (activeFixedTab?.id ?? null) &&
              autoFocusNewTab
            }
            projectId={projectId}
            environmentId={thread.environmentId ?? null}
            currentThreadId={thread.id}
            onAutoFocusHandled={() => setAutoFocusNewTab(false)}
            onSelect={(sel: FileSearchSelection) => {
              fileTabs.selectFileSearchResult(sel);
              panelVis.openCompactDrawer();
            }}
            onOpenBrowser={() => {
              fileTabs.activateTab(tab.id);
              openBrowserAndReveal();
            }}
            onStartTerminal={
              canCreateTerminal
                ? () => {
                    fileTabs.activateTab(tab.id);
                    startTerminal();
                  }
                : undefined
            }
            pluginActions={pluginPanelActions}
          />
        );
      case "workspace-file-preview": {
        const abs = resolveAbsoluteFilePath({
          path: tab.path,
          rootPath: environment?.path ?? null,
        });
        return (
          <LazyWorkspaceFilePreviewTabContent
            activePath={tab.path}
            copyPath={abs}
            environmentId={tab.environmentId}
            hostFallbackPath={
              !isCloudThread && tab.environmentId === thread.environmentId
                ? abs
                : null
            }
            isPanelOpen={isPanelOpen}
            lineRange={tab.lineRange}
            markdownLinkRouting={buildMarkdownPreviewLinkRouting({
              baseDir: abs ? getAbsoluteDirname({ path: abs }) : undefined,
              onOpenLink: links.openTimelineLink,
              onOpenLocalFileLink: links.openLocalFileLink,
              rootPath: timelineWorkspaceRoot ?? null,
            })}
            onOpenInEditor={links.openFileInEditor}
            onRevealInFinder={links.revealInFinder}
            onOpenInBrowser={links.openInBrowser}
            onSelectionAddToChat={addSelectionToChat}
            source={tab.source}
            statusLabel={tab.statusLabel}
            threadId={thread.id}
          />
        );
      }
      case "host-file-preview": {
        const baseDir = getAbsoluteDirname({ path: tab.path });
        return (
          <LazyHostFilePreviewTabContent
            activePath={tab.path}
            copyPath={tab.path}
            environmentId={tab.environmentId}
            isPanelOpen={isPanelOpen}
            lineRange={tab.lineRange}
            markdownLinkRouting={buildMarkdownPreviewLinkRouting({
              baseDir,
              onOpenLink: links.openTimelineLink,
              onOpenLocalFileLink: links.openLocalFileLink,
              rootPath: resolveHostPreviewRootPath({
                baseDir,
                storageRoot: storageViewer.threadStorageRootPath,
                workspaceRoot: timelineWorkspaceRoot ?? null,
              }),
            })}
            onOpenInEditor={links.openHostFileInEditor}
            onRevealInFinder={links.revealInFinder}
            onOpenInBrowser={links.openInBrowser}
            onDownload={isCloudThread ? openCloudFile : undefined}
            onSelectionAddToChat={addSelectionToChat}
            threadId={thread.id}
          />
        );
      }
      case "thread-storage-file-preview": {
        const abs = resolveAbsoluteFilePath({
          path: tab.path,
          rootPath: storageViewer.threadStorageRootPath,
        });
        return (
          <LazyThreadStorageFilePreviewTabContent
            activePath={tab.path}
            copyPath={abs}
            isPanelOpen={isPanelOpen}
            lineRange={tab.lineRange}
            markdownLinkRouting={buildMarkdownPreviewLinkRouting({
              baseDir: abs ? getAbsoluteDirname({ path: abs }) : undefined,
              onOpenLink: links.openTimelineLink,
              onOpenLocalFileLink: links.openLocalFileLink,
              rootPath: storageViewer.threadStorageRootPath,
            })}
            onOpenInEditor={links.openStorageFileInEditor}
            onRevealInFinder={links.revealInFinder}
            onOpenInBrowser={links.openInBrowser}
            onSelectionAddToChat={addSelectionToChat}
            threadId={thread.id}
          />
        );
      }
      case "plugin-panel": {
        const orig = createFileOpenerOriginalTab(tab);
        return (
          <ThreadTimelineNavigationProvider
            environmentId={thread.environmentId}
            onOpenLink={links.openTimelineLink}
            onOpenLocalFileLink={links.openLocalFileLink}
            resolveMentionLink={links.resolveMentionLink}
            threadId={thread.id}
            workspaceRootPath={timelineWorkspaceRoot}
          >
            <PluginPanelTabContent
              tab={tab}
              context={{ kind: "thread", threadId: thread.id }}
              fileOpenerOriginal={orig ? renderTabContent(orig) : undefined}
            />
          </ThreadTimelineNavigationProvider>
        );
      }
    }
  };

  const panelTabs = buildSecondaryPanelTabs({
    tabs: syncedFileTabs,
    pluginActions: threadPanelActions,
    terminalsById,
    activateTab: activateTabAndReveal,
    closeTab: fileTabs.closeTab,
    activateTerminal: (id) => {
      setAutoFocusTerminal(true);
      setActiveTerminal(id);
      panelVis.openCompactDrawer();
    },
    closeTerminal: closeTerminalTab,
    renderContent: renderTabContent,
    renderWorkspaceFileIcon: (path) => (
      <WorkspaceFileTabIcon path={path} threadId={threadId} />
    ),
  });

  const showGithubLogin =
    isCloudThread &&
    thread.archivedAt === null &&
    !thread.teleport &&
    !cloudState.data?.authRequired &&
    Boolean(thread.projectCopy);
  const showPendingClaudeLogin =
    thread.providerId === "claude-code" &&
    thread.archivedAt === null &&
    ((!isCloudThread && thread.status === "pending") ||
      (isCloudThread &&
        cloudState.data?.authRequired === true &&
        !providerAuthFailed &&
        !findLatestCloudLoginRowId(sentEdit.displayedTimelineRows)));
  const hasTrailing =
    sentEdit.waitingCommands.length > 0 ||
    Boolean(chatCardInteraction) ||
    Boolean(cloudState.data?.usageLimit) ||
    Boolean(fullDisk) ||
    showGithubLogin ||
    showPendingClaudeLogin;

  return (
    <>
      <ThreadArchiveCommandHandler thread={thread} />
      <ThreadRenameCommandHandler thread={thread} />
      <ThreadPinCommandHandler thread={thread} />
      <ThreadProviderContext.Provider value={providerCtx}>
        <PluginThreadPanelNavigationProvider openThreadPanel={openPluginPanel}>
          <div
            className="contents"
            data-thread-view={thread.id}
            data-director-thread={
              isMentionableHiddenThread(thread) ? "true" : undefined
            }
          >
            <MarkdownLocalFileContextMenuContext.Provider
              value={links.getLocalFileContextMenuItems}
            >
              <BrowserTabLifecycleObserver
                browserTabs={fileTabs.browserTabs}
                threadId={thread.id}
              />
              <UrlOpenRoutingProvider
                openInAppBrowser={canUseAppBrowser ? openBrowserAndReveal : null}
              >
                <AppNavigationHostProvider
                  capabilities={{
                    openFilePreview: links.openLiveFilePreview,
                    openFixedTab: openFixedTabIntent,
                  }}
                >
                  <ThreadDetailSecondaryContent
                    header={
                      <>
                        <ThreadDetailHeader
                          actionsMenu={
                            <ThreadActionsMenu
                              thread={thread}
                              triggerClassName={HEADER_ICON_BUTTON_CLASS}
                              responsiveActions={responsiveActions}
                            />
                          }
                          childPillLabel={
                            isSideChat
                              ? "side chat"
                              : thread.parentThreadId
                                ? "child"
                                : null
                          }
                          isExperiment={thread.originPluginId === EXPERIMENT_TAG}
                          isSecondaryPanelOpen={isPanelOpen}
                          onClosePane={pane.onRequestClose ?? undefined}
                          onToggleSecondaryPanel={toggleSecondaryPanel}
                          onStartSideChat={startSideChat}
                          pluginActions={
                            <PluginThreadHeaderActions
                              threadId={thread.id}
                              projectId={thread.projectId}
                            />
                          }
                          shareButton={
                            <>
                              <NeverStopHeaderPill thread={thread} />
                              {!isCompact && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 gap-1.5 px-2 text-xs text-muted-foreground opacity-35 transition-[color,background-color,opacity] hover:text-foreground hover:opacity-100 focus-visible:opacity-100 @max-md/page-header:hidden"
                                  onClick={reportBug}
                                >
                                  <Icon name="Bug" className="size-3.5" />
                                  Report a bug
                                </Button>
                              )}
                              {!lock && (
                                <ThreadShareButton
                                  key={thread.id}
                                  threadId={thread.id}
                                  projectId={thread.projectId}
                                />
                              )}
                            </>
                          }
                          threadId={thread.id}
                          threadPurpose={thread.purpose ?? null}
                          threadTitle={getThreadDisplayTitle(thread)}
                        />
                        {showSubagentBar && (
                          <SubagentBar
                            childThreads={childSubset.data ?? []}
                            reserveRight={startSideChat != null}
                          />
                        )}
                      </>
                    }
                    footer={
                      <ThreadDetailPromptArea
                        activeBackgroundAgentCount={
                          thread.activeBackgroundAgentCount
                        }
                        canUseGitUi={canUseGitUi}
                        contextWindowUsage={timeline.contextWindowUsage}
                        environmentCheckout={
                          workspaceStatus
                            ? formatWorkspaceCheckoutDisplay({
                                checkout: workspaceStatus.checkout,
                              })
                            : undefined
                        }
                        environmentCompactLabel={envChrome?.environmentCompactLabel}
                        environmentHost={envChrome?.environmentHost}
                        environmentIcon={envChrome?.environmentIcon}
                        environmentLabel={envChrome?.environmentLabel}
                        environmentMachineProvider={
                          envChrome?.environmentMachineProvider
                        }
                        environmentProviderName={envChrome?.environmentProviderName}
                        environmentGoneStatus={envGoneStatus}
                        environmentHostId={environment?.hostId}
                        isEnvironmentActionPending={requestEnvAction.isPending}
                        onCreateNewThreadInEnvironment={
                          environment?.status === "ready" &&
                          environment.path !== null &&
                          projectId &&
                          thread.environmentId !== null
                            ? createInEnv
                            : undefined
                        }
                        onPullRequestMerge={prActions.onMerge}
                        onPullRequestDraft={prActions.onDraft}
                        onPullRequestReady={prActions.onReady}
                        onDismissPullRequest={prActions.dismissBanner}
                        pullRequestMergeMethod={prActions.mergeMethod}
                        onChangedFileClick={handleChangedFileClick}
                        projectId={projectId}
                        providerAuthFailed={providerAuthFailed}
                        sessionMissing={sessionMissing}
                        resolveMentionLink={links.resolveMentionLink}
                        workspaceChangedFilesSection={
                          canUseGitUi ? changedFiles : null
                        }
                        workspaceStatusPending={
                          canUseGitUi &&
                          (envQuery.isLoading || workStatusQuery.isLoading)
                        }
                        contextBannerMergeBase={
                          canUseGitUi &&
                          mergeBase.showMergeBase &&
                          mergeBase.effectiveMergeBaseBranch
                            ? {
                                branch: mergeBase.effectiveMergeBaseBranch,
                                branchRef: gitDiff.selectedMergeBaseBranchRef,
                                options: gitDiff.mergeBaseBranchOptions,
                                remoteOptions:
                                  gitDiff.mergeBaseRemoteBranchOptions,
                                optionsLoading:
                                  gitDiff.isLoadingMergeBaseBranchOptions,
                                onChange: mergeBase.handleMergeBaseBranchChange,
                                onPickerOpenChange: (open) => {
                                  if (open) {
                                    setRequestedMergeBaseEnvId(
                                      thread.environmentId ?? null,
                                    );
                                  }
                                },
                                onSearchQueryChange:
                                  gitDiff.setMergeBaseBranchSearchQuery,
                              }
                            : null
                        }
                        composerFocusRequestNonce={composerFocusNonce}
                        sendMessage={sendMessage}
                        sentMessageEdit={sentEdit.sentMessageEdit}
                        steerActiveThreadOnEnter={
                          systemConfig.data?.generalSettings
                            .steerActiveThreadOnEnter ??
                          defaultAppSettings.steerActiveThreadOnEnter
                        }
                        pendingInteractions={pendingInteractions}
                        pendingInteractionsInitialLoading={interactionsLoading}
                        queuedMessageCount={thread.queuedMessageCount}
                        pendingTodos={timeline.pendingTodos}
                        activePromptMode={timeline.activePromptMode}
                        goal={timeline.goal}
                        modelFallback={timeline.modelFallback}
                        activeWorkflows={timeline.activeWorkflows}
                        activeBackgroundCommands={
                          timeline.activeBackgroundCommands
                        }
                        childPendingInteractions={childPendingInteractions}
                        pullRequest={prActions.visiblePullRequest}
                        promptSuggestionTurnKey={
                          isTimelinePending
                            ? null
                            : (timeline.timelineRows.at(-1)?.sourceSeqEnd ?? 0)
                        }
                        thread={thread}
                      />
                    }
                    isMetadataLoading={envQuery.isLoading}
                    isSecondaryPanelOpen={isPanelOpen}
                    isConversationCollapsed={convoCollapsed}
                    isBoundedPane={pane.isBoundedPane}
                    lock={lock}
                    onToggleSecondaryPanel={toggleSecondaryPanel}
                    onToggleConversationCollapse={() =>
                      setConvoCollapsed((c) => !c)
                    }
                    renderHostedPanel={(panel) => (
                      <MarkdownLocalFileContextMenuContext.Provider
                        value={links.getLocalFileContextMenuItems}
                      >
                        <UrlOpenRoutingProvider
                          openInAppBrowser={
                            canUseAppBrowser ? openBrowserAndReveal : null
                          }
                        >
                          {panel}
                        </UrlOpenRoutingProvider>
                      </MarkdownLocalFileContextMenuContext.Provider>
                    )}
                    metadata={{
                      thread,
                      projectId,
                      parentThreadProjectId: parentThread?.projectId ?? null,
                      parentThreadDisplayName:
                        parentThread?.title?.trim() ||
                        thread.parentThreadId ||
                        null,
                      parentThreads: loadParents
                        ? (parentSubset.data ?? EMPTY_PARENTS)
                        : EMPTY_PARENTS,
                      canAssignToParent: isRoot,
                      canTakeOverThread: Boolean(thread.parentThreadId),
                      isLoadingParentThreads: parentSubset.isLoading,
                      isParentThreadsError: parentSubset.isError,
                      environment: environment ?? null,
                      environmentProvisioningFailure:
                        thread.status === "error" &&
                        thread.environmentId === null &&
                        hasThreadProvisioningFailure(timeline.timelineRows),
                      environmentDisplayHost: envDisplayHost,
                      cloudWorkspacePath: isCloudGit
                        ? (cloudWorkspace.data?.path ?? null)
                        : undefined,
                      workspaceStatus,
                      workspaceStatusError: workStatusQuery.error ?? null,
                      workspaceUnavailable,
                      pullRequest,
                      selectedMergeBaseBranch: gitDiff.selectedMergeBaseBranch,
                      mergeBaseBranchRef: gitDiff.selectedMergeBaseBranchRef,
                      mergeBaseBranchOptions: gitDiff.mergeBaseBranchOptions,
                      mergeBaseRemoteBranchOptions:
                        gitDiff.mergeBaseRemoteBranchOptions,
                      isLoadingMergeBaseBranchOptions:
                        gitDiff.isLoadingMergeBaseBranchOptions,
                      updateThreadPending:
                        updateThread.isPending || updateEnv.isPending,
                      storage:
                        envHost?.status === "connected"
                          ? {
                              controller: storageBrowser,
                              filesError: storageViewer.threadStorageFilesError,
                              isFilesLoading:
                                storageViewer.isThreadStorageFilesLoading,
                            }
                          : undefined,
                      onAssignParent: (nextId) => {
                        if (!updateThread.isPending) {
                          updateThread.mutate({
                            id: thread.id,
                            parentThreadId: nextId,
                          });
                        }
                      },
                      onParentSelectorOpenChange: (open) => {
                        if (open) setParentReqThreadId(thread.id);
                      },
                      onRetryParentThreads: parentSubset.retry,
                      onMergeBaseBranchChange:
                        mergeBase.handleMergeBaseBranchChange,
                      onMergeBasePickerOpenChange: (open) => {
                        if (open) {
                          setRequestedMergeBaseEnvId(
                            thread.environmentId ?? null,
                          );
                        }
                      },
                      onMergeBaseBranchSearchQueryChange:
                        gitDiff.setMergeBaseBranchSearchQuery,
                      onChangedFileClick: canUseGitUi
                        ? handleChangedFileClick
                        : undefined,
                      onCommitClick: canUseGitUi ? openCommitDiff : undefined,
                    }}
                    secondaryPanel={{
                      activeTab: activeFixedTab,
                      canUseGitUi,
                      gitDiffTabStatus: gitDiffStatus,
                      environmentId: gitEnvId ?? undefined,
                      workspaceRootPath: environment?.path,
                      tabs: panelTabs,
                      fixedTabs: fixedPanelButtons,
                      splitPanelStateId: thread.id,
                      renderBrowserDeck,
                      isOpen: isPanelOpen,
                      onClose: panelVis.closePanel,
                      onCollapse: panelVis.closePanel,
                      onClearPendingGitDiffIntent:
                        gitDiff.clearPendingGitDiffIntent,
                      onOpenFileInEditor: isCloudGit
                        ? undefined
                        : links.openFileInEditor,
                      onTabReorder: fileTabs.reorderTab,
                      onOpenNewTab: openNewTab,
                      onRetryGitDiffEligibility: () => void envQuery.refetch(),
                      onOpenFilePreview: isCloudGit
                        ? undefined
                        : (relPath) => {
                            if (thread.environmentId) {
                              links.openLiveFilePreview({
                                target: {
                                  kind: "workspace",
                                  environmentId: thread.environmentId,
                                  path: relPath,
                                },
                                location: null,
                              });
                            }
                          },
                      onSelectionAddToChat: addSelectionToChat,
                      pendingGitDiffCommitSha: gitDiff.pendingGitDiffCommitSha,
                      pendingGitDiffScrollPath: gitDiff.pendingGitDiffScrollPath,
                      requestedMergeBaseBranch:
                        gitDiff.requestedMergeBaseBranch,
                      onPanelFocus: touchTabs,
                    }}
                    timeline={{
                      activeThinking: timeline.activeThinking,
                      activeTurnStartedAt: timeline.activeTurnStartedAt,
                      // Cloud forks get their own sandbox, so local child cap does not apply.
                      canSpawnChild:
                        thread.canSpawnChild || isCloudThread,
                      contextBoundarySeq: timeline.contextBoundarySeq,
                      threadOriginKind: originKind,
                      hasOlderTimelineRows: timeline.hasOlderTimelineRows,
                      hostConnectionNotice: hostNoticeFor(
                        thread,
                        ambiguousHost?.name ?? null,
                      ),
                      leadingContent: threadOrigin ? (
                        <ThreadOriginMarker origin={threadOrigin} />
                      ) : undefined,
                      trailingContent: hasTrailing ? (
                        <>
                          <BackgroundCommandBubbles
                            rows={sentEdit.waitingCommands}
                          />
                          {/* Out of Cloud Credits row where work stopped (ADR 20261118-214337). */}
                          {cloudState.data?.usageLimit && (
                            <CloudUsageLimitNotice
                              launchCap={cloudState.data.launchCap}
                              onRunLocal={
                                waitsToStart ? runFirstLocally : undefined
                              }
                              className="mt-1 px-2"
                            />
                          )}
                          {fullDisk && (
                            <CloudDiskNotice
                              chat
                              threadId={thread.id}
                              disk={fullDisk}
                              awake={cloudState.data?.awake}
                              vps={cloudState.data?.vps}
                              messageWaits={
                                (cloudState.data?.pendingDelivery ?? 0) > 0
                              }
                            />
                          )}
                          {showGithubLogin && thread.projectCopy && (
                            <CloudGithubLoginRow
                              key={thread.id}
                              threadId={thread.id}
                              projectCopy={thread.projectCopy}
                              className="mt-1 px-2"
                            />
                          )}
                          {showPendingClaudeLogin && (
                            <PendingClaudeSignInRow
                              threadId={thread.id}
                              isCloud={isCloudThread}
                              hostId={environment?.hostId}
                              environmentId={thread.environmentId}
                              className="mt-1 px-2"
                            />
                          )}
                          {chatCardInteraction && (
                            <div className="pt-2">
                              <ThreadPendingInteractionBanner
                                interaction={chatCardInteraction}
                                threadId={thread.id}
                              />
                            </div>
                          )}
                        </>
                      ) : undefined,
                      computerUseWaits: isComputerUseRequest(chatCardInteraction),
                      isLoadingOlderTimelineRows:
                        timeline.isLoadingOlderTimelineRows,
                      isThreadTimelinePending: isTimelinePending,
                      timelineError: Boolean(timeline.timelineError),
                      onForkMessage: isForkable
                        ? (target) => void forkMessage(target)
                        : undefined,
                      onEditMessage: sentEdit.handleEditMessage,
                      editMessageBlockedReason: sentEdit.editBlockedReason,
                      inlineMessageEditor: sentEdit.inlineMessageEditor,
                      onMessageAddToChat: addSelectionToChat,
                      onSendToMainMessage:
                        isSideChat && sourceThreadId ? sendToMain : undefined,
                      onSelectionAddToChat: addSelectionToChat,
                      onLoadOlderRows: timeline.loadOlderTimelineRows,
                      onOpenLink: links.openTimelineLink,
                      onOpenLocalFileLink: links.openLocalFileLink,
                      onOpenPluginPanel: openPluginPanel,
                      onTitleAction: links.resolveTitleAction,
                      projectId,
                      resolveMentionLink: links.resolveMentionLink,
                      showOngoingIndicator:
                        (sentEdit.activePendingEdit !== null ||
                          (thread.status !== "stopping" &&
                            latestInteraction === null &&
                            isRunningThreadRuntimeDisplayStatus(
                              thread.runtime.displayStatus,
                            ))) &&
                        !fullDisk &&
                        !isTimelinePending,
                      ongoingIndicatorLabel:
                        thread.runtime.displayStatus === "host-reconnecting"
                          ? "Waiting for reconnection"
                          : undefined,
                      timelineRows: sentEdit.displayedTimelineRows,
                      isStopping:
                        thread.status === "stopping" &&
                        sentEdit.activePendingEdit === null,
                      stoppingAnchorAt: thread.updatedAt,
                      threadId: thread.id,
                      threadRuntimeDisplayStatus: thread.runtime.displayStatus,
                      unreadDividerAutoScroll: unreadDivider.autoScroll,
                      unreadDividerPlacement: unreadDivider.placement,
                      workspaceRootPath: timelineWorkspaceRoot,
                    }}
                  />
                  {canUseGitUi && (
                    <ThreadGitActionDialog
                      target={gitActions.threadGitActionDialog.target}
                      branchName={
                        workspaceStatus?.branch?.currentBranch ?? undefined
                      }
                      gitStatusDisplay={getGitStatusDisplay(workspaceStatus, {
                        mergeBaseBranch: mergeBase.effectiveMergeBaseBranch,
                        showBranchComparison: mergeBase.showBranchComparisonUi,
                        error: workStatusQuery.error,
                        workspaceUnavailable,
                        workspaceDeleted: environment?.status === "destroyed",
                        workspaceParked: parkedEnvironmentMessage(environment),
                      })}
                      changedFilesSection={workingTreeFiles}
                      onOpenChange={(open) => {
                        if (!open) gitActions.threadGitActionDialog.onClose();
                      }}
                      onCommit={gitActions.handleCommitThread}
                    />
                  )}
                </AppNavigationHostProvider>
              </UrlOpenRoutingProvider>
            </MarkdownLocalFileContextMenuContext.Provider>
          </div>
        </PluginThreadPanelNavigationProvider>
      </ThreadProviderContext.Provider>
    </>
  );
}
