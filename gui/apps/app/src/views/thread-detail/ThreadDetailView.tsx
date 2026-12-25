import { RoomHttpError } from "@/lib/net/sdk";
import { macIsOff } from "@/cloud/cloud-mode";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { randomId } from "@/lib/random-id";
import { useCommittedRef } from "@/hooks/useLatestRef";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateEnvironmentWorkspaceStateQueries } from "@/hooks/cache-owners/environment-cache-effects";
import { moveThreadDetailBootstrap } from "@/hooks/cache-owners/thread-detail-cache-owner";
import { useSystemProviderInfo } from "@/hooks/queries/system-queries";
import { useCloudLock, useCloudroomConnection, cloudFeatureSupported, useOpenCloudFile, useCloudroomThread, useCloudroomThreadWorkspace } from "@/hooks/queries/cloudroom-queries";
import { useNavigate } from "react-router";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { findPane, replacePaneContent } from "@/lib/split/layout";
import { splitLayoutAtom } from "@/lib/split/state";
import { useDesktopBrowserReveal } from "@/lib/shell/desktop-browser";
import { atomWithStorage } from "jotai/utils";
import {
  isRunningThreadRuntimeDisplayStatus,
  type ThreadTimelineEditMessageHandler,
  type ThreadTimelineEditMessageTarget,
  type ThreadTimelineInlineMessageEditor,
  type ThreadTimelineAddToChatHandler,
  type ThreadTimelineForkMessageHandler,
  type ThreadTimelineLinkHandler,
  type ThreadTimelineLocalFileLink,
  type ThreadTimelineOpenPluginPanelHandler,
  type TimelineTitleActionResolver,
  useThreadTimelineController,
} from "@/components/thread/timeline";
import { serializePluginPanelParams } from "@/lib/plugins/panel-params";
import { ThreadProviderContext } from "@/components/thread/thread-provider-context";
import {
  cloudGitEnvironmentId,
  defaultAppSettings,
  isBackgroundCommandTaskType,
  isMentionableHiddenThread,
  isStopHeldReport,
  parkedEnvironmentMessage,
  resolveEnvironmentMergeBaseBranch,
  type PromptInput,
  type ThreadListEntry,
  type ThreadWithRuntime,
  SIDE_CHAT_PLUGIN_ID,
} from "@cloudroom/domain";
import type {
  PullRequestMergeMethod,
  TerminalSession,
  TimelineRow,
  TimelineUserConversationRow,
} from "@cloudroom/server-contract";
import type { WorkspaceOpenTarget } from "@cloudroom/host-daemon-contract";
import { appToast } from "@/components/ui/app-toast";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import {
  setPerfUiState,
  useSlowRenderSpan,
  useThreadOpenTiming,
  watchPanelOpen,
} from "@/lib/perf";
import type {
  ThreadSecondaryPanel as ThreadSecondaryPanelTab,
} from "@/components/right-panel/store/tab-model";
import { useForkThreadFromMessage } from "@/hooks/useForkThreadFromMessage";
import {
  isThreadForkable,
  getProjectComposeRoutePath,
  getRootComposeRoutePath,
  getThreadRoutePath,
  type ThreadRoutePathArgs,
} from "@cloudroom/client-core";
import { useRequestEnvironmentAction } from "../../hooks/mutations/environment-mutations";
import {
  useArchiveThreadAndChildren,
  useMarkThreadRead,
  useUpdateThread,
} from "../../hooks/mutations/thread-state-mutations";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";
import {
  useCreateThreadQueuedMessage,
  useEditThreadMessage,
  useSendThreadMessage,
} from "../../hooks/mutations/thread-runtime-mutations";
import { useUpdateEnvironment } from "../../hooks/mutations/environment-mutations";
import {
  useEnvironment,
  getEnvironmentPullRequestFromResponse,
  useEnvironmentPullRequest,
  useEnvironmentWorkStatus,
} from "../../hooks/queries/environment-queries";
import {
  useChildThreadPendingAttention,
  type ChildThreadPendingAttentionSource,
} from "../../hooks/queries/child-thread-pending-interactions";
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
} from "../../hooks/queries/thread-queries";
import { isTransientReadError } from "@/hooks/queries/query-helpers";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { subscribeComposerFocusRequests } from "@/lib/composer/registry";
import { ThreadGitActionDialog } from "@/components/dialogs/ThreadGitActionDialog";
import { PageShell } from "@/components/ui/page-shell.js";
import { RouteLoadingSkeleton } from "@/components/ui/route-loading-skeleton";
import { HEADER_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import {
  ThreadActionsMenu,
  type ThreadActionsMenuResponsiveAction,
} from "@/components/thread/ThreadActionsMenu";
import { ThreadShareButton } from "@/components/thread/ThreadShareButton";
import { PluginThreadHeaderActions } from "@/components/plugin/PluginThreadHeaderActions";
import {
  formatEnvironmentDisplay,
  type EnvironmentDisplayHostContext,
} from "@cloudroom/core-ui";
import { assertNever } from "@cloudroom/thread-view";
import { useCreateThreadInEnvironment } from "@/hooks/useCreateThreadInEnvironment";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { selectHosts, useHosts } from "@/hooks/queries/host-queries";
import { openHostFileInBrowser } from "@/hooks/queries/host-file-preview-query";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useConnectionAwareQueryState } from "@/hooks/queries/connection-aware-query-state";
import {
  useCloseThreadTerminal,
  useCreateThreadTerminal,
  useThreadTerminals,
} from "@/hooks/queries/thread-terminal-queries";
import {
  findEnvironmentDisplayProvider,
  getEnvironmentSummaryChrome,
  isHostAmbiguous,
  formatWorkspaceCheckoutDisplay,
} from "@/lib/display/workspaces";
import { useSystemEnvironmentProviders } from "@/hooks/queries/environment-provider-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import {
  getAbsoluteDirname,
  isAbsoluteFilePathWithinRoot,
  resolveAbsoluteFilePath,
} from "@/lib/links/paths";
import { getGitStatusDisplay } from "@/components/workspace/workspace-status";
import {
  selectWorkspaceChangedFilesSection,
  type WorkspaceChangedFileSelection,
} from "@/components/workspace/workspace-change-summary";
import {
  getThreadDisplayTitle,
  hasThreadProvisioningFailure,
} from "@/lib/threads/threads";
import { hasThreadAuthFailure } from "@/lib/thread-auth-failure";
import { hasMissingSession } from "@/components/MissingSessionNotice";
import {
  getMutationErrorMessage,
  showMutationErrorToast,
} from "@/lib/display/errors";
import {
  isPromptDraftEmpty,
  promptInputToDraft,
  type PromptDraftState,
} from "@cloudroom/client-core";
import {
  createJsonLocalStorage,
  createLocalStorageEnumStorage,
} from "@/lib/settings/storage";
import { isRoutePath } from "@/lib/links/routes";
import {
  useEnvironmentMergeBase,
  useGitDiffPanel,
} from "@/components/diff/diff-panel-hooks";
import {
  createGitDiffFixedTabDestination,
  GIT_DIFF_FIXED_TAB_REFERENCE,
  resolveGitDiffTabStatus,
} from "@/components/diff/diff-store";
import {
  createThreadInfoFixedTabDestination,
  THREAD_INFO_FIXED_TAB_REFERENCE,
} from "@/components/right-panel/tabs/thread-info";
import { ThreadDetailHeader } from "./ThreadDetailHeader";
import { NeverStopHeaderPill } from "@/components/thread/NeverStopHeaderPill";
import { SubagentBar } from "./SubagentBar";
import { showSubagentBarAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import {
  ThreadDetailPromptArea,
  type ThreadDetailSentMessageEdit,
} from "./ThreadDetailPromptArea";
import { type ContextBannerMergeBaseConfig } from "@/components/promptbox/banner/ThreadPromptContextBanner";
import {
  ThreadOriginMarker,
  type ThreadOrigin,
} from "@/components/thread/timeline/ThreadOriginMarker";
import { ThreadDetailSecondaryContent } from "./ThreadDetailSecondaryContent";
import {
  useThreadSecondaryPanelDrawerVisibility,
  useThreadSecondaryPanelVisibility,
  type ThreadSecondaryPanelHostFileOpenHandler,
  type ThreadSecondaryPanelStorageFileOpenHandler,
  type ThreadSecondaryPanelWorkspaceFileOpenHandler,
  type ThreadSecondaryPanelFileOpenOptions,
} from "./useThreadSecondaryPanelVisibility";
import type { HostConnectionNotice } from "@/components/thread/timeline/ThreadTimelineSurface";
import {
  shouldLoadThreadStorageFileList,
  useThreadStorageViewer,
} from "@/components/right-panel/tabs/thread-storage";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { BrowserTabLifecycleObserver } from "@/components/right-panel/tabs/browser-visibility";
import {
  LazyBrowserTabDeck,
  LazyHostFilePreviewTabContent,
  LazyNewTabPage,
  LazyThreadStorageFilePreviewTabContent,
  LazyThreadTerminalPanel,
  LazyWorkspaceFilePreviewTabContent,
} from "@/components/right-panel/shell/lazy-chunks";
import type { BrowserAddressFocusRequest } from "@/components/right-panel/tabs/browser-tab";
import { SIDE_CHAT_PLUGIN_PANEL_ACTION_ID } from "@/lib/composer/inputs";
import { buildSecondaryPanelTabs } from "@/components/right-panel/shell/buildSecondaryPanelTabs";
import { WorkspaceFileTabIcon } from "@/components/right-panel/tabs/agent-file-edit";
import {
  PluginPanelTabContent,
  usePluginPanelActions,
} from "@/components/plugin/PluginPanelActions";
import { createFileOpenerOriginalTab } from "@/components/plugin/file-opener-tabs";
import {
  PluginThreadPanelNavigationProvider,
  usePublishThreadPanelOpener,
} from "@/components/plugin/plugin-thread-panel-navigation";
import { ThreadTimelineNavigationProvider } from "@/components/thread/timeline/ThreadTimelineNavigationContext";
import { usePluginSlots } from "@/lib/plugins/slots";
import {
  getFileExtension,
  isChatCardPluginInteraction,
} from "@/lib/plugins/resolvers";
import { ThreadPendingInteractionBanner } from "@/components/thread/pending-interactions/ThreadPendingInteractionBanner";
import { CloudDiskNotice } from "@/components/CloudDiskNotice";
import { CloudUsageLimitNotice } from "@/components/CloudUsageLimitNotice";
import { PendingClaudeSignInRow } from "@/components/thread/timeline/AuthFailureRow";
import { BackgroundCommandBubbles } from "@/components/thread/timeline/BackgroundCommandBubble";
import { CloudGithubLoginRow, findLatestCloudLoginRowId } from "@/components/thread/timeline/CloudLoginRow";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  getRoomDesktopInfo,
  getDesktopBrowserApi,
  isDesktopBrowserAvailable,
} from "@/lib/room-desktop";
import {
  useOpenLinksInAppBrowserPreference,
} from "@/lib/links/link-target";
import {
  openUrlByPreference,
  openUrlInExternalBrowser,
  UrlOpenRoutingProvider,
} from "@/lib/links/open-url";
import {
  AppNavigationHostProvider,
  type AppFilePreviewIntent,
  type AppFixedTabOpenIntent,
  openAppFixedTabFromDestinations,
} from "@/lib/shell/navigation";
import {
  getFileBasename,
  toFilePreviewLineRange,
} from "@/lib/links/plugin-files";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";
import { getFilePreviewLineRangeStart } from "@cloudroom/client-core";
import {
  useThreadStorageBrowser,
  type ThreadStoragePathSelectHandler,
} from "@/components/right-panel/tabs/thread-storage";
import {
  useThreadFileTabs,
  type FileSearchSelection,
} from "@/components/right-panel/store/use-panel-tabs";
import { isSecondaryFileTab } from "@/components/right-panel/store/tab-ops";
import { useThreadOpenFileSignal } from "@/components/right-panel/tabs/thread-storage";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type { SecondaryPanelFixedTab } from "@/components/right-panel/shell/panel-shell";
import { useThreadGitActions } from "./useThreadGitActions";
import { useSendSideChatMessageToMain } from "./useSendSideChatMessageToMain";
import { useThreadReadTracking } from "@/hooks/useThreadReadTracking";
import { useThreadUnreadDividerState } from "./useThreadUnreadDividerState";
import { useAutoOpenGeneratedImages } from "./useAutoOpenGeneratedImages";
import {
  buildTerminalSyncedSecondaryFileTabs,
  getRetainedTerminalTabId,
  syncTerminalTabsInFixedPanelState,
} from "@/components/right-panel/store/tab-ops";
import {
  buildOpenInEditorHandler,
  resolveEnvironmentOpenContext,
  resolveWorkspaceChangedFileOpenTarget,
  resolveThreadWorkspaceOpenPath,
} from "./threadWorkspaceOpenPath";
import {
  asksHostIfFolder,
  isThreadHostFolder,
  readRowFilePath,
  resolveThreadLocalFileLink,
  type ThreadLocalFileLinkResolution,
} from "@/lib/links/file-links";
import {
  MarkdownLocalFileContextMenuContext,
  type MarkdownLocalFileContextMenuItem,
} from "@/components/ui/markdown-link-routing";
import { buildMarkdownPreviewLinkRouting } from "@/components/ui/markdown-message-link-routing";
import {
  useFixedPanelTabsStorageMaintenance,
  useReconciledFixedPanelTabsState,
  useRemoveFixedRightTerminalTab,
  useSetFixedRightTerminalActiveTerminal,
  useTouchFixedPanelTabsState,
  useUpdateFixedPanelTabsState,
} from "@/components/right-panel/store/panel-atoms";
import {
  createGitDiffFixedPanelTab,
  createNewTabFixedPanelTab,
  createThreadInfoFixedPanelTab,
  type SecondaryFileFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import { isRootThread } from "./threadParentSelectorOptions";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
} from "@/components/thread/terminal/useThreadTerminalController";
import {
  getActiveFixedSecondaryTab,
  useSetThreadSecondaryPanelSelection,
  useToggleThreadSecondaryPanelSelection,
} from "./threadSecondaryPanelSelection";
import { useRouteState } from "@/hooks/useRouteState";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { DefaultPaneContextProvider, usePaneContext } from "./PaneContext";
import { threadPaneContent } from "./splitThreadNavigation";
import { ThreadArchiveCommandHandler } from "./ThreadArchiveCommandHandler";
import { ThreadPinCommandHandler } from "./ThreadPinCommandHandler";
import { ThreadRenameCommandHandler } from "./ThreadRenameCommandHandler";

const EMPTY_PARENT_THREADS: readonly ThreadListEntry[] = [];
const EMPTY_PROJECT_THREAD_SUBSET_FILTERS =
  {} satisfies ProjectThreadSubsetFilters;
const EMPTY_TERMINAL_SESSIONS: readonly TerminalSession[] = [];
const DEFAULT_PULL_REQUEST_MERGE_METHOD: PullRequestMergeMethod = "merge";
const PULL_REQUEST_MERGE_METHOD_STORAGE_KEY = "room.pullRequest.mergeMethod";
const DISMISSED_PULL_REQUEST_BANNERS_STORAGE_KEY =
  "room.pullRequest.dismissedBanners";
const MAX_DISMISSED_PULL_REQUEST_BANNERS = 200;
const REPORT_BUG_PROMPT =
  "Using the 'feedback' tool you have, report the following thing to David, the founder of Cloudroom... ";

function isPullRequestMergeMethod(
  value: string,
): value is PullRequestMergeMethod {
  return value === "merge" || value === "squash" || value === "rebase";
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

const pullRequestMergeMethodAtom = atomWithStorage<PullRequestMergeMethod>(
  PULL_REQUEST_MERGE_METHOD_STORAGE_KEY,
  DEFAULT_PULL_REQUEST_MERGE_METHOD,
  createLocalStorageEnumStorage<PullRequestMergeMethod>(
    isPullRequestMergeMethod,
  ),
  { getOnInit: true },
);

const dismissedPullRequestBannersAtom = atomWithStorage<string[]>(
  DISMISSED_PULL_REQUEST_BANNERS_STORAGE_KEY,
  [],
  createJsonLocalStorage<string[]>(isStringArray),
  { getOnInit: true },
);

type MergeBasePickerOpenChangeHandler = NonNullable<
  ContextBannerMergeBaseConfig["onPickerOpenChange"]
>;
type SecondaryPanelChangeHandler = (panel: ThreadSecondaryPanelTab) => void;
type OpenInEditorHandler = NonNullable<
  ReturnType<typeof buildOpenInEditorHandler>
>;
type OpenFilePreviewHandler = (relativePath: string) => void;

interface SentMessageEditSession {
  draft: PromptDraftState;
  operationId: string;
  target: ThreadTimelineEditMessageTarget;
  threadId: string;
}

interface PendingSentMessageEdit {
  input: PromptInput[];
  operationId: string;
  row: TimelineUserConversationRow;
  settled: boolean;
  threadId: string;
}

function hasTimelineRowId(
  rows: readonly TimelineRow[],
  rowId: string,
): boolean {
  return rows.some(
    (row) =>
      row.id === rowId ||
      (row.kind === "turn" &&
        row.children !== null &&
        hasTimelineRowId(row.children, rowId)),
  );
}

function findFirstUserRow(
  rows: readonly TimelineRow[],
): TimelineUserConversationRow | null {
  for (const row of rows) {
    if (row.kind === "conversation" && row.role === "user") return row;
    if (row.kind === "turn" && row.children !== null) {
      const userRow = findFirstUserRow(row.children);
      if (userRow !== null) return userRow;
    }
  }
  return null;
}

function hasLandedSentMessageEdit(
  rows: readonly TimelineRow[],
  edit: PendingSentMessageEdit,
): boolean {
  return (
    !hasTimelineRowId(rows, edit.row.id) &&
    rows.some(
      (row) =>
        row.kind === "conversation" &&
        row.role === "user" &&
        row.sourceSeqStart >= edit.row.sourceSeqStart,
    )
  );
}

function showPendingSentMessageEdit(
  rows: TimelineRow[],
  edit: PendingSentMessageEdit,
): TimelineRow[] {
  if (hasLandedSentMessageEdit(rows, edit)) {
    return rows;
  }
  const text = edit.input.flatMap((item) =>
    item.type === "text" && item.visibility !== "agent-only" ? [item] : [],
  );
  return [
    ...rows.filter((row) => row.sourceSeqStart < edit.row.sourceSeqStart),
    {
      ...edit.row,
      text: text.map((item) => item.text).join("\n\n"),
      mentions: text.length === 1 ? text[0]!.mentions : [],
    },
  ];
}

function getPullRequestMergeLoadingTitle(
  method: PullRequestMergeMethod,
): string {
  switch (method) {
    case "merge":
      return "Merging pull request";
    case "squash":
      return "Squash merging pull request";
    case "rebase":
      return "Rebase merging pull request";
  }
}

interface ThreadDetailViewPageProps {
  surface: "page";
}

interface ThreadDetailViewPaneProps extends ThreadRoutePathArgs {
  surface: "pane";
}

type ThreadDetailViewProps =
  | ThreadDetailViewPageProps
  | ThreadDetailViewPaneProps;

interface ResolveHostFilePreviewLinkRootPathArgs {
  baseDir: string | undefined;
  threadStorageRootPath: string | null;
  workspaceRootPath: string | null;
}

function buildHostConnectionNotice(
  thread: ThreadWithRuntime,
  hostName: string | null,
): HostConnectionNotice | null {
  const displayStatus = thread.runtime.displayStatus;
  if (
    displayStatus !== "host-reconnecting" &&
    displayStatus !== "waiting-for-host"
  ) {
    return null;
  }

  const subject = hostName ?? "Host";
  return {
    label:
      displayStatus === "host-reconnecting"
        ? `${subject} disconnected. Waiting for reconnection...`
        : `${subject} disconnected`,
    tone: displayStatus === "host-reconnecting" ? "pending" : "error",
  };
}

function buildOpenTargetMenuItemLabel(target: WorkspaceOpenTarget): string {
  return `Open in ${target.label}`;
}

function resolveHostFilePreviewLinkRootPath({
  baseDir,
  threadStorageRootPath,
  workspaceRootPath,
}: ResolveHostFilePreviewLinkRootPathArgs): string | null {
  if (baseDir === undefined) {
    return null;
  }

  if (
    workspaceRootPath !== null &&
    isAbsoluteFilePathWithinRoot({
      candidatePath: baseDir,
      rootPath: workspaceRootPath,
    })
  ) {
    return workspaceRootPath;
  }

  if (
    threadStorageRootPath !== null &&
    isAbsoluteFilePathWithinRoot({
      candidatePath: baseDir,
      rootPath: threadStorageRootPath,
    })
  ) {
    return threadStorageRootPath;
  }

  return null;
}

function ThreadDetailNotFound() {
  return (
    <PageShell contentClassName="min-h-full items-center justify-center">
      <p className="py-12 text-center text-sm text-destructive">Not found</p>
    </PageShell>
  );
}

function RoutedThreadDetailView() {
  const { projectId, threadId } = useRouteState();

  if (!projectId || !threadId) {
    return <ThreadDetailNotFound />;
  }

  return (
    <DefaultPaneContextProvider>
      <ThreadDetailViewInternal projectId={projectId} threadId={threadId} />
    </DefaultPaneContextProvider>
  );
}

export function ThreadDetailView(props: ThreadDetailViewProps) {
  useSlowRenderSpan("thread_detail");
  if (props.surface === "pane") {
    return <ThreadDetailViewInternal {...props} />;
  }
  return <RoutedThreadDetailView />;
}

function ThreadDetailViewInternal(props: ThreadRoutePathArgs) {
  const { projectId, threadId } = props;
  const {
    isFocused,
    isHidden,
    navigateInPane,
    onRequestClose,
    isBoundedPane,
    paneId,
  } = usePaneContext();
  const isPaneVisible = !isHidden;
  const [postPaintSettled, setPostPaintSettled] = useState(
    () =>
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function",
  );
  useEffect(() => {
    if (!isPaneVisible || postPaintSettled) return;
    const frame = window.requestAnimationFrame(() => setPostPaintSettled(true));
    return () => window.cancelAnimationFrame(frame);
  }, [isPaneVisible, postPaintSettled]);
  const navigate = useNavigate();
  const setSplitLayout = useSetAtom(splitLayoutAtom);
  useFixedPanelTabsStorageMaintenance();
  const systemConfigQuery = useSystemConfig();
  const threadDetailBootstrapQuery = useThreadDetailBootstrap(threadId, {
    enabled: isPaneVisible,
  });
  const hasThreadDetailBootstrapSettled =
    threadDetailBootstrapQuery.isSuccess || threadDetailBootstrapQuery.isError;
  const {
    data: thread,
    isFetching,
    isLoadingError,
    isPlaceholderData,
    error,
  } = useThread(threadId, {
    enabled: isPaneVisible && hasThreadDetailBootstrapSettled,
    refetchOnMount: didThreadDetailBootstrapRefreshAfterMount(
      threadDetailBootstrapQuery,
    )
      ? false
      : "always",
  });
  const environmentQuery = useEnvironment(thread?.environmentId, {
    enabled: isPaneVisible && hasThreadDetailBootstrapSettled,
    staleTime: 5_000,
  });
  const environment = environmentQuery.data;
  const lock = useCloudLock(thread?.executionTarget);
  const isCloudGit = !thread?.environmentId && thread?.executionTarget === "cloud";
  const gitEnvironmentId = isCloudGit
    ? cloudGitEnvironmentId(thread.id)
    : (thread?.environmentId ?? null);
  const gitDiffTabStatus = resolveGitDiffTabStatus({
    environmentId: gitEnvironmentId,
    environmentIsGitRepo: isCloudGit ? true : environment?.isGitRepo,
    environmentLoadFailed: environmentQuery.isError,
    environmentOwnsPath: environment?.managed,
    hasResolvedThread: thread !== undefined,
    threadArchived: thread?.archivedAt != null,
  });
  const threadFixedViewTabs = useMemo(
    () => [
      createThreadInfoFixedPanelTab(),
      ...(gitDiffTabStatus === "ineligible"
        ? []
        : [createGitDiffFixedPanelTab()]),
    ],
    [gitDiffTabStatus],
  );
  const fixedPanelTabsState = useReconciledFixedPanelTabsState({
    fixedTabs: threadFixedViewTabs,
    isAuthoritative:
      gitDiffTabStatus === "eligible" || gitDiffTabStatus === "ineligible",
    panelStateId: threadId,
    syncThreadId: threadId,
  });
  const isPersistedSecondaryPanelOpen = fixedPanelTabsState.secondary.isOpen;
  const activeFixedSecondaryTab = getActiveFixedSecondaryTab({
    fixedPanelTabsState,
  });
  const openFixedSecondaryTab = isPersistedSecondaryPanelOpen
    ? activeFixedSecondaryTab
    : null;
  const retainedTerminalId = getRetainedTerminalTabId({
    activeTab: activeFixedSecondaryTab,
    isPanelOpen: isPersistedSecondaryPanelOpen,
  });
  const activeFixedSecondaryTabId = activeFixedSecondaryTab?.id ?? null;
  const renderSecondaryPanelAsDrawer = useIsCompactViewport();
  const secondaryPanelDrawerVisibility =
    useThreadSecondaryPanelDrawerVisibility({
      isCompactViewport: renderSecondaryPanelAsDrawer,
      threadId,
    });
  const isSecondaryPanelOpen = renderSecondaryPanelAsDrawer
    ? secondaryPanelDrawerVisibility.isDrawerVisible
    : isPersistedSecondaryPanelOpen;
  const shouldRunDeferredPaneQueries =
    isPaneVisible && (postPaintSettled || isSecondaryPanelOpen);
  const touchFixedPanelTabsState = useTouchFixedPanelTabsState(
    threadId,
    threadId,
  );
  const setActiveFixedTerminal = useSetFixedRightTerminalActiveTerminal(
    threadId,
    threadId,
  );
  const [shouldAutoFocusTerminal, setShouldAutoFocusTerminal] = useState(false);
  const handleTerminalAutoFocusHandled = useCallback(
    () => setShouldAutoFocusTerminal(false),
    [],
  );
  const removeFixedTerminalTab = useRemoveFixedRightTerminalTab(
    threadId,
    threadId,
    secondaryPanelDrawerVisibility.closeDrawer,
  );
  const updateFixedPanelTabsState = useUpdateFixedPanelTabsState(
    threadId,
    threadId,
  );
  const setThreadSecondaryPanel = useSetThreadSecondaryPanelSelection(
    threadId,
    threadId,
  );
  const toggleDefaultPersistedSecondaryPanel =
    useToggleThreadSecondaryPanelSelection(threadId, threadId);
  const threadQueryState = useConnectionAwareQueryState({
    hasResolvedData: thread !== undefined,
    isFetching: threadDetailBootstrapQuery.isFetching || isFetching,
    isLoadingError,
    isRecoverableLoadingError: isTransientReadError(error),
  });
  const threadOriginKind = thread?.originKind ?? null;
  const isSideChatThread =
    threadOriginKind === "fork" &&
    thread?.originPluginId === SIDE_CHAT_PLUGIN_ID;
  const threadSourceThreadId =
    thread?.sourceThreadId ??
    (thread && threadOriginKind ? thread.parentThreadId : null);
  const { data: parentThread } = useThread(thread?.parentThreadId ?? "", {
    enabled: isPaneVisible,
  });
  const { data: sourceThread } = useThread(threadSourceThreadId ?? "", {
    enabled: isPaneVisible,
  });
  const pendingInteractionsQuery = useThreadPendingInteractions(
    thread?.id ?? "",
    {
      enabled:
        isPaneVisible &&
        threadQueryState.status === "ready" &&
        Boolean(thread?.id),
    },
  );
  const pendingInteractions = pendingInteractionsQuery.data ?? [];
  const pendingInteractionsInitialLoading = isPendingInteractionStateUnknown(
    pendingInteractionsQuery.data,
    pendingInteractionsQuery.isFetching,
  );
  const latestPendingInteraction = getLatestPendingInteraction(pendingInteractions);
  const hasPendingInteraction = latestPendingInteraction !== null;
  // Chat-card requests (GPU approvals, browser control setup) sit at the end of the chat, not in place of the composer.
  const chatCardInteraction =
    latestPendingInteraction?.origin?.kind === "plugin" &&
    isChatCardPluginInteraction(
      latestPendingInteraction.origin.pluginId,
      latestPendingInteraction.origin.rendererId,
    )
      ? latestPendingInteraction
      : null;
  const { data: queuedMessagesForEditEligibility = [] } =
    useThreadQueuedMessages(thread?.id ?? "", {
      enabled:
        isPaneVisible &&
        threadQueryState.status === "ready" &&
        Boolean(thread?.id),
    });
  const unreadDividerState = useThreadUnreadDividerState({
    routeThreadId: threadId,
    thread,
  });
  const [requestedMergeBaseEnvId, setRequestedMergeBaseEnvId] = useState<
    string | null | undefined
  >(undefined);
  const currentMergeBaseEnvId = thread?.environmentId ?? null;
  const hasRequestedMergeBaseOptions =
    requestedMergeBaseEnvId !== undefined &&
    requestedMergeBaseEnvId === currentMergeBaseEnvId;
  const [shouldAutoFocusNewTab, setShouldAutoFocusNewTab] = useState(false);
  const handleNewTabAutoFocusHandled = useCallback(
    () => setShouldAutoFocusNewTab(false),
    [],
  );
  const [browserAddressFocusRequest, setBrowserAddressFocusRequest] =
    useState<BrowserAddressFocusRequest | null>(null);
  const shouldLoadThreadStorageFiles = shouldLoadThreadStorageFileList({
    hasThread: thread !== undefined,
    isSecondaryPanelOpen,
    secondaryTabs: fixedPanelTabsState.secondary.tabs,
  });
  const {
    checkThreadStorageFileExists,
    isThreadStorageFilesLoading,
    refetchThreadStorageFiles,
    threadStorageFiles,
    threadStorageFilesError,
    threadStorageRootPath,
  } = useThreadStorageViewer({
    fileListEnabled: isPaneVisible && shouldLoadThreadStorageFiles,
    threadId,
  });
  const terminalsListQuery = useThreadTerminals(threadId, {
    enabled: isPaneVisible && isSecondaryPanelOpen,
  });
  const {
    activeBrowserTab,
    activeHostFileLineRange,
    activeHostFilePath,
    activeStorageFilePath,
    activeWorkspaceFilePath,
    browserTabs,
    clearActiveFileTabs,
    activateTab,
    closeTab,
    openTab,
    openPluginPanel,
    orderedSecondaryFileTabs,
    reopenClosedTab,
    reorderTab,
    selectFileSearchResult,
    updateBrowserTab,
  } = useThreadFileTabs({
    panelStateId: threadId,
    syncThreadId: threadId,
    environmentId: thread?.environmentId,
    onCloseLastTab: secondaryPanelDrawerVisibility.closeDrawer,
    retainedTerminalId,
    storageFileExists: checkThreadStorageFileExists,
    storageFiles: threadStorageFiles,
    terminalSessions: terminalsListQuery.data?.sessions,
  });
  const {
    fileOpeners: pluginFileOpeners,
    threadPanelActions: pluginThreadPanelActions,
  } = usePluginSlots();
  useThreadOpenFileSignal({
    threadId,
    environmentId: thread?.environmentId,
    openTab,
  });
  const browserDeckThreadId = thread?.id ?? null;
  const browserDeckEnvironmentId = thread?.environmentId ?? null;
  const handleBrowserAddressFocusRequestConsumed = useCallback(
    (request: BrowserAddressFocusRequest) => {
      setBrowserAddressFocusRequest((current) =>
        current?.requestId === request.requestId &&
        current.tabId === request.tabId
          ? null
          : current,
      );
    },
    [],
  );
  const activeBrowserTabIdDefault = activeBrowserTab?.id ?? null;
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
      if (browserDeckThreadId === null) {
        return null;
      }
      const resolvedActiveBrowserTabId =
        activeBrowserTabId === undefined
          ? activeBrowserTabIdDefault
          : activeBrowserTabId;
      return (
        <LazyBrowserTabDeck
          browserTabs={browserTabs}
          activeBrowserTabId={resolvedActiveBrowserTabId}
          addressFocusRequest={browserAddressFocusRequest}
          onAddressFocusRequestConsumed={
            handleBrowserAddressFocusRequestConsumed
          }
          environmentId={browserDeckEnvironmentId}
          canShowNativeBrowserView={canShowNativeBrowserView}
          canHandleBrowserCommands={canHandleBrowserCommands}
          canPublish
          onNativeFocus={onNativeFocus}
          threadId={browserDeckThreadId}
          onUpdate={updateBrowserTab}
        />
      );
    },
    [
      activeBrowserTabIdDefault,
      browserAddressFocusRequest,
      browserTabs,
      browserDeckEnvironmentId,
      browserDeckThreadId,
      handleBrowserAddressFocusRequestConsumed,
      updateBrowserTab,
    ],
  );
  const openPersistedWorkspaceFile =
    useCallback<ThreadSecondaryPanelWorkspaceFileOpenHandler>(
      (file, options) =>
        openTab({ kind: "workspace-file-preview", tab: file }, options),
      [openTab],
    );
  const openPersistedStorageFile =
    useCallback<ThreadSecondaryPanelStorageFileOpenHandler>(
      (file, options) =>
        openTab({ kind: "thread-storage-file-preview", tab: file }, options),
      [openTab],
    );
  const openPersistedHostFile =
    useCallback<ThreadSecondaryPanelHostFileOpenHandler>(
      (file, options) =>
        openTab({ kind: "host-file-preview", tab: file }, options),
      [openTab],
    );
  const openBrowserTab = useCallback(
    (url?: string) => {
      const browserUrl = url ?? "";
      const tab = openTab({ kind: "browser", url: browserUrl });
      if (browserUrl.length === 0 && tab?.kind === "browser") {
        setBrowserAddressFocusRequest((current) => ({
          requestId: (current?.requestId ?? 0) + 1,
          tabId: tab.id,
        }));
      }
    },
    [openTab],
  );
  const openNewTab = useCallback(() => {
    openTab({ kind: "new-tab" });
  }, [openTab]);
  const [openLinksInAppBrowser] = useOpenLinksInAppBrowserPreference();
  const desktopBrowserAvailable = isDesktopBrowserAvailable();
  const canOpenUrlsInAppBrowser = desktopBrowserAvailable;
  const browserTabIds = useMemo(
    () => new Set(browserTabs.map((tab) => tab.id)),
    [browserTabs],
  );
  const isThreadRoot = isRootThread(thread);
  const [
    parentThreadsRequestedForThreadId,
    setParentThreadsRequestedForThreadId,
  ] = useState<string | null>(null);
  const shouldLoadParentThreads =
    threadQueryState.status === "ready" &&
    isThreadRoot &&
    parentThreadsRequestedForThreadId === thread?.id;
  const parentThreadSubsetQuery = useProjectThreadSubset({
    enabled: isPaneVisible && shouldLoadParentThreads,
    filters: EMPTY_PROJECT_THREAD_SUBSET_FILTERS,
    projectId,
  });
  const showSubagentBar = useAtomValue(showSubagentBarAtom);
  const childThreadSubsetQuery = useChildThreads({
    enabled:
      isPaneVisible &&
      threadQueryState.status === "ready" &&
      Boolean(thread?.id),
    parentThreadId: thread?.id,
  });
  const parentThreads = useMemo(
    () =>
      shouldLoadParentThreads
        ? (parentThreadSubsetQuery.data ?? EMPTY_PARENT_THREADS)
        : EMPTY_PARENT_THREADS,
    [parentThreadSubsetQuery.data, shouldLoadParentThreads],
  );
  const parentSelectorThreadId = thread?.id;
  const handleParentSelectorOpenChange = useCallback(
    (open: boolean) => {
      if (open && parentSelectorThreadId) {
        setParentThreadsRequestedForThreadId(parentSelectorThreadId);
      }
    },
    [parentSelectorThreadId],
  );
  const handleRetryParentThreads = parentThreadSubsetQuery.retry;
  const {
    activePromptMode,
    activeThinking,
    activeWorkflows,
    activeBackgroundCommands,
    contextBoundarySeq,
    contextWindowUsage,
    goal,
    hasOlderTimelineRows,
    isLoadingOlderTimelineRows,
    loadOlderTimelineRows,
    modelFallback,
    pendingTodos,
    timelineError,
    timelineLoading,
    timelineRows,
  } = useThreadTimelineController({
    enabled: isPaneVisible,
    threadId,
  });
  const sendMessage = useSendThreadMessage();
  const editMessage = useEditThreadMessage();
  const createQueuedMessage = useCreateThreadQueuedMessage();
  const requestEnvironmentAction = useRequestEnvironmentAction();
  const [pullRequestMergeMethod, setPullRequestMergeMethod] = useAtom(
    pullRequestMergeMethodAtom,
  );
  const [dismissedPullRequestBanners, setDismissedPullRequestBanners] = useAtom(
    dismissedPullRequestBannersAtom,
  );
  const markThreadRead = useMarkThreadRead();
  const updateEnvironment = useUpdateEnvironment();
  const updateThread = useUpdateThread({
    errorMessage: "Failed to assign parent thread.",
  });
  const createTerminal = useCreateThreadTerminal();
  const closeTerminal = useCloseThreadTerminal();
  const loadedTerminalSessions = terminalsListQuery.data?.sessions;
  const terminalSessions = loadedTerminalSessions ?? EMPTY_TERMINAL_SESSIONS;
  const terminalsById = useMemo(
    () => new Map(terminalSessions.map((session) => [session.id, session])),
    [terminalSessions],
  );
  const syncedOrderedSecondaryFileTabs = useMemo(
    () =>
      loadedTerminalSessions === undefined
        ? orderedSecondaryFileTabs
        : buildTerminalSyncedSecondaryFileTabs({
            orderedTabs: orderedSecondaryFileTabs,
            retainedTerminalId,
            terminalSessions: loadedTerminalSessions,
          }),
    [loadedTerminalSessions, orderedSecondaryFileTabs, retainedTerminalId],
  );
  useEffect(() => {
    if (terminalsListQuery.data === undefined) {
      return;
    }
    updateFixedPanelTabsState((state) =>
      syncTerminalTabsInFixedPanelState({
        retainedTerminalId,
        state,
        terminalSessions,
      }),
    );
  }, [
    retainedTerminalId,
    terminalSessions,
    terminalsListQuery.data,
    updateFixedPanelTabsState,
  ]);
  const hostsQuery = useHosts({
    enabled:
      isPaneVisible &&
      hasThreadDetailBootstrapSettled &&
      thread?.environmentId !== null &&
      thread?.environmentId !== undefined,
  });
  const connectedHostIds = useMemo(
    () =>
      new Set(
        (hostsQuery.data ?? [])
          .filter((host) => host.status === "connected")
          .map((host) => host.id),
      ),
    [hostsQuery.data],
  );
  const resolvedThreadEnvironmentHost = useMemo(() => {
    const hosts = hostsQuery.data ?? [];
    const environmentHostId = environment?.hostId;
    if (!environmentHostId) return null;
    return hosts.find((host) => host.id === environmentHostId) ?? null;
  }, [environment?.hostId, hostsQuery.data]);
  const hasMultipleMachines =
    selectHosts(hostsQuery.data, "persistent").length > 1;
  const threadEnvironmentHost = isHostAmbiguous(
    hasMultipleMachines,
    resolvedThreadEnvironmentHost?.type ?? null,
  )
    ? resolvedThreadEnvironmentHost
    : null;
  const hostConnectionNotice = useMemo(
    () =>
      thread
        ? buildHostConnectionNotice(thread, threadEnvironmentHost?.name ?? null)
        : null,
    [thread, threadEnvironmentHost],
  );
  const forkThreadFromMessage = useForkThreadFromMessage({
    sourceThread: thread ?? null,
  });
  const handleForkMessage = useCallback<ThreadTimelineForkMessageHandler>(
    (target) => {
      void forkThreadFromMessage(target);
    },
    [forkThreadFromMessage],
  );
  const cloudConnection = useCloudroomConnection();
  const threadProviderInfo = useSystemProviderInfo(
    thread?.environmentId
      ? {
          enabled: true,
          environmentId: thread.environmentId,
          providerId: thread.providerId,
        }
      : {
          enabled: thread !== undefined,
          providerId: thread?.providerId,
        },
  );
  const threadProviderPluginId = threadProviderInfo?.pluginId ?? null;
  const threadProviderContextValue = useMemo(
    () => ({
      providerId: thread?.providerId ?? null,
      pluginId: threadProviderPluginId,
    }),
    [thread?.providerId, threadProviderPluginId],
  );
  const isForkAvailable = isThreadForkable(thread ?? null);
  const pluginPanelActions = usePluginPanelActions({
    forkAvailable: isForkAvailable,
    openPluginPanel,
    threadId,
  });
  const sideChatAction = pluginPanelActions.find(
    (action) =>
      action.id ===
      `plugin-action:${SIDE_CHAT_PLUGIN_ID}:${SIDE_CHAT_PLUGIN_PANEL_ACTION_ID}`,
  );
  const dismissCompactKeyboard = useCallback(() => {
    if (!renderSecondaryPanelAsDrawer) {
      return;
    }
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
  }, [renderSecondaryPanelAsDrawer]);
  const selectionPromptDraftProjectId = thread?.projectId ?? projectId;
  const selectionPromptDraftThreadId = thread?.id ?? "";
  const selectionPromptDraft = useMemo(
    () =>
      getPromptDraftAccessor({
        kind: "thread",
        projectId: selectionPromptDraftProjectId,
        threadId: selectionPromptDraftThreadId,
      }),
    [selectionPromptDraftProjectId, selectionPromptDraftThreadId],
  );
  const addQuoteToComposer = selectionPromptDraft.addQuote;
  const [composerFocusRequestNonce, setComposerFocusRequestNonce] = useState(0);
  // Feedback #116: users could not find how to report bugs. Fill this composer when empty, else a new thread.
  const reportBug = useCallback(() => {
    void fetchWithAppSurface("/api/v1/cloudroom/bug-report-clicked", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
    if (!lock && isPromptDraftEmpty(selectionPromptDraft.getCurrent())) {
      selectionPromptDraft.setDraft({ text: REPORT_BUG_PROMPT, mentions: [], attachments: [] });
      setComposerFocusRequestNonce((nonce) => nonce + 1);
      return;
    }
    void navigate(getRootComposeRoutePath(), {
      state: { focusPrompt: true, initialPrompt: REPORT_BUG_PROMPT, replaceInitialPrompt: true },
    });
  }, [lock, navigate, selectionPromptDraft]);
  // Mobile PWA header is tight; show only the bug icon so the title keeps its room.
  const [sentMessageEditSession, setSentMessageEditSession] =
    useState<SentMessageEditSession | null>(null);
  const [sentMessageEditHostElement, setSentMessageEditHostElement] =
    useState<HTMLDivElement | null>(null);
  const activeThreadIdForEdit = thread?.id;
  const activeSentMessageEditSession =
    sentMessageEditSession !== null &&
    sentMessageEditSession.threadId === activeThreadIdForEdit
      ? sentMessageEditSession
      : null;
  const [pendingSentMessageEdit, setPendingSentMessageEdit] =
    useState<PendingSentMessageEdit | null>(null);
  const activePendingSentMessageEditRaw =
    pendingSentMessageEdit !== null &&
    pendingSentMessageEdit.threadId === activeThreadIdForEdit
      ? pendingSentMessageEdit
      : null;
  const pendingSentMessageEditLanded =
    activePendingSentMessageEditRaw?.settled === true &&
    hasLandedSentMessageEdit(timelineRows, activePendingSentMessageEditRaw);
  const activePendingSentMessageEdit = pendingSentMessageEditLanded
    ? null
    : activePendingSentMessageEditRaw;
  const displayedTimelineRows = useMemo(
    () =>
      activePendingSentMessageEdit
        ? showPendingSentMessageEdit(timelineRows, activePendingSentMessageEdit)
        : timelineRows,
    [activePendingSentMessageEdit, timelineRows],
  );
  const settledPendingSentMessageEditId = pendingSentMessageEdit?.settled
    ? pendingSentMessageEdit.operationId
    : null;
  useEffect(() => {
    if (settledPendingSentMessageEditId === null) {
      return;
    }
    const timer = setTimeout(
      () => {
        setPendingSentMessageEdit((current) =>
          current?.operationId === settledPendingSentMessageEditId
            ? null
            : current,
        );
      },
      pendingSentMessageEditLanded ? 0 : 15_000,
    );
    return () => clearTimeout(timer);
  }, [pendingSentMessageEditLanded, settledPendingSentMessageEditId]);
  const canOfferSentMessageEdit =
    thread !== undefined &&
    (thread.executionTarget !== "cloud" ||
      cloudFeatureSupported(cloudConnection.data, thread.providerId, "rewind")) &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    !hasPendingInteraction &&
    sentMessageEditSession === null &&
    activePendingSentMessageEdit === null &&
    !sendMessage.isPending &&
    !createQueuedMessage.isPending &&
    !editMessage.isPending &&
    !(timelineLoading && timelineRows.length === 0) &&
    // Same rule as the server: reports Stop is holding wait out an edit
    // (#821). Cloud has no such hold, so any queued row blocks it there.
    (thread.executionTarget === "cloud"
      ? queuedMessagesForEditEligibility.length === 0
      : queuedMessagesForEditEligibility.every(isStopHeldReport));
  const waitingCommands = activeBackgroundCommands.filter((row) =>
    isBackgroundCommandTaskType(row.taskType),
  );
  // A Local Codex edit stops its commands first, like Stop (#1774).
  const sentMessageEditStopsCommands =
    thread?.providerId === "codex" && thread.executionTarget !== "cloud";
  const sentMessageEditWaitsForBackgroundWork =
    activeWorkflows.length > 0 ||
    (thread?.activeBackgroundAgentCount ?? 0) > 0 ||
    (activeBackgroundCommands.length > 0 && !sentMessageEditStopsCommands);
  const canEditSentMessages =
    canOfferSentMessageEdit && !sentMessageEditWaitsForBackgroundWork;
  const sentMessageEditEntryRef = useCommittedRef({
    canEditSentMessages,
    thread,
  });
  const handleEditSentMessage = useCallback<ThreadTimelineEditMessageHandler>(
    (target: ThreadTimelineEditMessageTarget) => {
      const current = sentMessageEditEntryRef.current;
      if (!current.thread || !current.canEditSentMessages) {
        return;
      }
      const editDraft = promptInputToDraft(target.input);
      setSentMessageEditHostElement(null);
      setSentMessageEditSession({
        draft: editDraft,
        operationId: randomId(),
        target,
        threadId: current.thread.id,
      });
    },
    [sentMessageEditEntryRef],
  );
  const sentMessageEditThreadId = sentMessageEditSession?.threadId ?? null;
  const sentMessageEditTargetMessageId =
    sentMessageEditSession?.target.messageId ?? null;
  const currentThreadId = thread?.id ?? null;
  const sentMessageEditTargetStillPresent =
    sentMessageEditThreadId === currentThreadId &&
    sentMessageEditTargetMessageId !== null
      ? hasTimelineRowId(timelineRows, sentMessageEditTargetMessageId)
      : true;
  const shouldDiscardMissingSentMessageEdit =
    sentMessageEditThreadId !== null &&
    sentMessageEditThreadId === currentThreadId &&
    !timelineLoading &&
    !sentMessageEditTargetStillPresent;
  useEffect(() => {
    if (!shouldDiscardMissingSentMessageEdit) {
      return;
    }
    setSentMessageEditHostElement(null);
    setSentMessageEditSession(null);
    appToast.warning("The message being edited is no longer available.");
  }, [shouldDiscardMissingSentMessageEdit]);
  const activeSentMessageEditOperationId =
    activeSentMessageEditSession?.operationId ?? null;
  const updateSentMessageEditDraft = useCallback(
    (update: (current: PromptDraftState) => PromptDraftState) => {
      setSentMessageEditSession((current) =>
        current?.operationId === activeSentMessageEditOperationId
          ? { ...current, draft: update(current.draft) }
          : current,
      );
    },
    [activeSentMessageEditOperationId],
  );
  const closeSentMessageEdit = useCallback((operationId: string) => {
    setSentMessageEditSession((current) =>
      current?.operationId === operationId ? null : current,
    );
  }, []);
  const cancelSentMessageEdit = useCallback(() => {
    if (!activeSentMessageEditSession) {
      return;
    }
    closeSentMessageEdit(activeSentMessageEditSession.operationId);
  }, [activeSentMessageEditSession, closeSentMessageEdit]);
  const submitSentMessageEdit = useCallback<
    ThreadDetailSentMessageEdit["onSubmit"]
  >(
    (target) => {
      if (!activeSentMessageEditSession) {
        return;
      }
      const session = activeSentMessageEditSession;
      const execution = target.execution;
      const row = timelineRows.find(
        (candidate) => candidate.id === session.target.messageId,
      );
      const optimistic = row?.kind === "conversation" && row.role === "user";
      if (optimistic) {
        setPendingSentMessageEdit({
          input: target.input,
          operationId: session.operationId,
          row,
          settled: false,
          threadId: session.threadId,
        });
        closeSentMessageEdit(session.operationId);
      }
      void editMessage
        .mutateAsync({
          id: session.threadId,
          operationId: session.operationId,
          expectedRequestSequence: session.target.expectedRequestSequence,
          input: target.input,
          ...(execution
            ? {
                model: execution.model,
                permissionMode: execution.permissionMode,
                reasoningLevel: execution.reasoningLevel,
                executionInputSources: execution.executionInputSources,
                ...(execution.supportsServiceTier && execution.serviceTier
                  ? { serviceTier: execution.serviceTier }
                  : {}),
              }
            : {}),
        })
        .then(() => {
          closeSentMessageEdit(session.operationId);
          setPendingSentMessageEdit((current) =>
            current?.operationId === session.operationId
              ? { ...current, settled: true }
              : current,
          );
        })
        .catch((error) => {
          if (optimistic) {
            setPendingSentMessageEdit((current) =>
              current?.operationId === session.operationId ? null : current,
            );
            setSentMessageEditHostElement(null);
            setSentMessageEditSession(
              (current) => current ?? { ...session, operationId: randomId() },
            );
          }
          showMutationErrorToast({
            error,
            fallbackMessage: "Failed to edit the message",
            lifecycleOperation: "edit_message",
          });
        });
    },
    [
      activeSentMessageEditSession,
      closeSentMessageEdit,
      editMessage,
      timelineRows,
    ],
  );
  const activeSentMessageEditTargetMessageId =
    activeSentMessageEditSession?.target.messageId ?? null;
  const inlineMessageEditor = useMemo<
    ThreadTimelineInlineMessageEditor | undefined
  >(
    () =>
      activeSentMessageEditTargetMessageId !== null
        ? {
            messageId: activeSentMessageEditTargetMessageId,
            onHostElementChange: setSentMessageEditHostElement,
          }
        : undefined,
    [activeSentMessageEditTargetMessageId],
  );
  const sentMessageEdit = useMemo<ThreadDetailSentMessageEdit | undefined>(
    () =>
      activeSentMessageEditSession
        ? {
            draft: activeSentMessageEditSession.draft,
            hostElement: sentMessageEditHostElement,
            isSubmitting: editMessage.isPending,
            operationId: activeSentMessageEditSession.operationId,
            onCancel: cancelSentMessageEdit,
            onSubmit: submitSentMessageEdit,
            updateDraft: updateSentMessageEditDraft,
          }
        : undefined,
    [
      activeSentMessageEditSession,
      cancelSentMessageEdit,
      editMessage.isPending,
      sentMessageEditHostElement,
      submitSentMessageEdit,
      updateSentMessageEditDraft,
    ],
  );
  useEffect(
    () =>
      subscribeComposerFocusRequests(selectionPromptDraft.storageKey, () =>
        setComposerFocusRequestNonce((nonce) => nonce + 1),
      ),
    [selectionPromptDraft.storageKey],
  );
  const handleSelectionAddToChat = useCallback<ThreadTimelineAddToChatHandler>(
    (text, attachments, source) => {
      dismissCompactKeyboard();
      addQuoteToComposer(text, attachments, source);
      setComposerFocusRequestNonce((nonce) => nonce + 1);
    },
    [addQuoteToComposer, dismissCompactKeyboard],
  );
  const sendSideChatMessageToMain = useSendSideChatMessageToMain({
    createQueuedMessage,
    isSideChatThread,
    threadId: thread?.id,
    threadSourceThreadId,
  });
  const handleSendToMainMessage =
    isSideChatThread && threadSourceThreadId !== null
      ? sendSideChatMessageToMain
      : undefined;
  const canUseGitUi = gitDiffTabStatus === "eligible";
  const isCloudThread = thread?.executionTarget === "cloud";
  const canCreateTerminal =
    isCloudThread ||
    (thread?.environmentId !== null &&
      thread?.environmentId !== undefined &&
      environment?.status === "ready" &&
      connectedHostIds.has(environment.hostId));
  const hostFileLinksAvailable = isCloudThread || Boolean(thread?.environmentId);
  const { mutate: openCloudFile } = useOpenCloudFile(threadId);
  // Cloud threads have no environment, so chat resolves relative file links against the sandbox checkout.
  const cloudThreadState = useCloudroomThread(
    threadId,
    isCloudThread && isPaneVisible,
  );
  const { mutate: archiveThread } = useArchiveThreadAndChildren();
  const setRootComposeProjectId = useSetRootComposeProjectId();
  // Free's Cloud used up before this thread ever started (David, 2026-11-26): its first message moves to a new Local
  // thread, and this empty Cloud thread is archived so the message can't also run here at the reset. Stop can't cancel
  // a first message whose start Cloud refuses, so archiving is the guard; Unarchive brings it back.
  const waitsToStart = isCloudThread && !cloudThreadState.data?.sessionId && (cloudThreadState.data?.pendingDelivery ?? 0) > 0;
  const fullDisk = isCloudThread && thread?.archivedAt === null && !cloudThreadState.data?.usageLimit && cloudThreadState.data?.disk?.paused ? cloudThreadState.data.disk : null;
  const runFirstMessageLocally = useCallback(() => {
    if (!thread) return;
    const text = displayedTimelineRows.find((row) => row.kind === "conversation" && row.role === "user")?.text ?? "";
    archiveThread({ id: thread.id });
    setRootComposeProjectId(thread.projectId);
    void navigate(getRootComposeRoutePath(), {
      state: { focusPrompt: true, executionTarget: "local", ...(text ? { initialPrompt: text, replaceInitialPrompt: true } : {}) },
    });
    appToast.success("Moved to a new Local thread. Press Send to run it. The Cloud thread is archived.");
  }, [archiveThread, displayedTimelineRows, navigate, setRootComposeProjectId, thread]);
  const cloudWorkspace = useCloudroomThreadWorkspace(
    threadId,
    isCloudThread &&
      isPaneVisible &&
      (Boolean(cloudThreadState.data?.sessionId) || macIsOff()),
  );
  const timelineWorkspaceRootPath =
    environment?.path ?? cloudWorkspace.data?.path ?? undefined;
  const createThreadInEnvironment = useCreateThreadInEnvironment({
    projectId,
    environmentId: thread?.environmentId ?? "",
  });
  const { providers: registeredEnvironmentProviders } =
    useSystemEnvironmentProviders();
  const { providers: registeredMachineProviders } = useSystemMachineProviders();
  const cloudDefaultStatusQuery = useEnvironmentWorkStatus(
    gitEnvironmentId,
    undefined,
    { enabled: canUseGitUi && isCloudGit && isPaneVisible },
  );
  const environmentMergeBaseBranch = isCloudGit
    ? cloudDefaultStatusQuery.data?.outcome === "available"
      ? (cloudDefaultStatusQuery.data.workspace.mergeBase?.mergeBaseBranch ??
        undefined)
      : undefined
    : resolveEnvironmentMergeBaseBranch(environment);
  const {
    clearPendingGitDiffIntent,
    closeThreadSecondaryPanel,
    isLoadingMergeBaseBranchOptions,
    mergeBaseBranchOptions,
    mergeBaseRemoteBranchOptions,
    openCommitDiff: openPersistedCommitDiff,
    openDiffFile: openPersistedDiffFile,
    openThreadDiffPanel: openPersistedDiffPanel,
    pendingGitDiffCommitSha,
    pendingGitDiffScrollPath,
    requestedMergeBaseBranch,
    selectedMergeBaseBranch,
    selectedMergeBaseBranchRef,
    setMergeBaseBranchSearchQuery,
    setSelectedMergeBaseBranch,
  } = useGitDiffPanel({
    activeSecondaryTab: openFixedSecondaryTab,
    clearActiveFileTabs,
    defaultMergeBaseBranch: environmentMergeBaseBranch,
    enabled: isPaneVisible,
    environmentId: canUseGitUi ? (gitEnvironmentId ?? undefined) : undefined,
    mergeBaseBranchOptionsEnabled:
      isPaneVisible && hasRequestedMergeBaseOptions,
    setThreadSecondaryPanel,
    threadId,
  });
  const {
    closePanel: closeSecondaryPanel,
    openCommitDiff: openGitDiffCommitDestination,
    openCompactDrawer,
    openDiffFile: openGitDiffFileDestination,
    openDiffPanel: openGitDiffDestination,
    openHostFile,
    openPanel: openFixedViewDestination,
    openStorageFile,
    openWorkspaceFile,
    togglePanel: toggleWorkspacePanel,
  } = useThreadSecondaryPanelVisibility({
    closePersistedPanel: closeThreadSecondaryPanel,
    drawerVisibility: secondaryPanelDrawerVisibility,
    isPersistedOpen: isPersistedSecondaryPanelOpen,
    isCompactViewport: renderSecondaryPanelAsDrawer,
    openPersistedCommitDiff,
    openPersistedDiffFile,
    openPersistedDiffPanel,
    openPersistedHostFile,
    openPersistedPanel: setThreadSecondaryPanel,
    openPersistedStorageFile,
    openPersistedWorkspaceFile,
    togglePersistedPanel: toggleDefaultPersistedSecondaryPanel,
  });
  const panelSnapshot = useRef({
    open: isSecondaryPanelOpen,
    state: fixedPanelTabsState.secondary,
  });
  useEffect(() => {
    panelSnapshot.current = {
      open: isSecondaryPanelOpen,
      state: fixedPanelTabsState.secondary,
    };
  });
  const toggleSecondaryPanel = useCallback(() => {
    if (!panelSnapshot.current.open) {
      watchPanelOpen(threadId, () => {
        const { open, state } = panelSnapshot.current;
        if (open) return null;
        return JSON.stringify({ ...state, tabs: state.tabs.map((t) => t.kind) });
      });
    }
    toggleWorkspacePanel();
  }, [threadId, toggleWorkspacePanel]);
  const fixedTabDestinations = useMemo(
    () => [
      createThreadInfoFixedTabDestination(() =>
        openFixedViewDestination("thread-info"),
      ),
      createGitDiffFixedTabDestination({
        eligible: canUseGitUi,
        openCommit: openGitDiffCommitDestination,
        openFile: openGitDiffFileDestination,
        openOrdinary: openGitDiffDestination,
      }),
    ],
    [
      canUseGitUi,
      openFixedViewDestination,
      openGitDiffCommitDestination,
      openGitDiffDestination,
      openGitDiffFileDestination,
    ],
  );
  const openFixedTab = useCallback(
    (intent: AppFixedTabOpenIntent): boolean =>
      openAppFixedTabFromDestinations(fixedTabDestinations, intent),
    [fixedTabDestinations],
  );
  const openSecondaryPanel = useCallback(
    (panel: ThreadSecondaryPanelTab) =>
      openFixedTab({
        surface: { kind: "current" },
        tab:
          panel === "git-diff"
            ? GIT_DIFF_FIXED_TAB_REFERENCE
            : THREAD_INFO_FIXED_TAB_REFERENCE,
      }),
    [openFixedTab],
  );
  const openSecondaryPanelDiffPanel = useCallback(
    () =>
      openFixedTab({
        surface: { kind: "current" },
        tab: GIT_DIFF_FIXED_TAB_REFERENCE,
      }),
    [openFixedTab],
  );
  const openSecondaryPanelDiffFile = useCallback(
    (path: string) =>
      openFixedTab({
        surface: { kind: "current" },
        tab: GIT_DIFF_FIXED_TAB_REFERENCE,
        target: { kind: "file", path },
      }),
    [openFixedTab],
  );
  const openSecondaryPanelCommitDiff = useCallback(
    (sha: string) =>
      openFixedTab({
        surface: { kind: "current" },
        tab: GIT_DIFF_FIXED_TAB_REFERENCE,
        target: { kind: "commit", sha },
      }),
    [openFixedTab],
  );
  const handleOpenLiveFilePreview = useCallback(
    (intent: AppFilePreviewIntent): boolean => {
      const normalized = normalizeExperimentalFileOpenOptions(intent);
      if (normalized === null || thread === undefined) return false;
      const lineRange = toFilePreviewLineRange(normalized.location);
      const options =
        intent.viewer === undefined ? undefined : { viewer: intent.viewer };
      switch (normalized.target.kind) {
        case "workspace":
          if (normalized.target.environmentId !== thread.environmentId) {
            return false;
          }
          openWorkspaceFile(
            {
              lineRange,
              path: normalized.target.path,
              source: { kind: "working-tree" },
              statusLabel: null,
            },
            options,
          );
          return true;
        case "host":
          if (normalized.target.hostId !== environment?.hostId) return false;
          openHostFile({ lineRange, path: normalized.target.path }, options);
          return true;
        case "thread-storage":
          if (normalized.target.threadId !== thread.id) return false;
          openStorageFile({ lineRange, path: normalized.target.path }, options);
          return true;
      }
    },
    [
      environment?.hostId,
      openHostFile,
      openStorageFile,
      openWorkspaceFile,
      thread,
    ],
  );
  const appNavigationCapabilities = useMemo(
    () => ({ openFilePreview: handleOpenLiveFilePreview, openFixedTab }),
    [handleOpenLiveFilePreview, openFixedTab],
  );
  const handleOpenTimelinePluginPanel =
    useCallback<ThreadTimelineOpenPluginPanelHandler>(
      ({ pluginId, actionId, title, params }) => {
        const action = pluginThreadPanelActions.find(
          (candidate) =>
            candidate.pluginId === pluginId && candidate.id === actionId,
        );
        if (action === undefined) return false;
        let paramsJson: string | null;
        try {
          paramsJson = serializePluginPanelParams(params);
        } catch (error) {
          console.warn(
            `[plugin:${pluginId}] messageDirective openThreadPanel params are invalid: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          return false;
        }
        openPluginPanel({
          pluginId,
          actionId,
          title: title ?? action.title,
          paramsJson,
        });
        openCompactDrawer();
        return true;
      },
      [openCompactDrawer, openPluginPanel, pluginThreadPanelActions],
    );
  const openBrowserTabAndReveal = useCallback(
    (url?: string) => {
      // A link clicked again goes back to its tab.
      const href = url && URL.canParse(url) ? new URL(url).href : null;
      const shown = browserTabs.find((tab) => tab.url === href);
      if (shown) activateTab(shown.id);
      else openBrowserTab(url);
      openCompactDrawer();
    },
    [activateTab, browserTabs, openBrowserTab, openCompactDrawer],
  );
  const handleOpenUrlByPreference = useCallback(
    (url: string) =>
      openUrlByPreference({
        desktopBrowserAvailable: canOpenUrlsInAppBrowser,
        openExternalBrowser: openUrlInExternalBrowser,
        openInAppBrowser: openBrowserTabAndReveal,
        openLinksInAppBrowser,
        url,
      }),
    [canOpenUrlsInAppBrowser, openBrowserTabAndReveal, openLinksInAppBrowser],
  );
  const handleSelectFileSearchResult = useCallback(
    (selection: FileSearchSelection) => {
      selectFileSearchResult(selection);
      openCompactDrawer();
    },
    [openCompactDrawer, selectFileSearchResult],
  );
  const handleActivateFileTab = useCallback(
    (tabId: string) => {
      activateTab(tabId);
      openCompactDrawer();
    },
    [activateTab, openCompactDrawer],
  );
  useDesktopBrowserReveal({
    threadId,
    isFocused,
    browserTabs,
    activateTab: handleActivateFileTab,
  });
  useEffect(() => {
    const browserApi = getDesktopBrowserApi();
    if (browserApi === null) {
      return;
    }
    if (browserApi.onScopedOpenTab) {
      return browserApi.onScopedOpenTab(({ tabId, url }) => {
        if (browserTabIds.has(tabId)) {
          handleOpenUrlByPreference(url);
        }
      });
    }
    return browserApi.onOpenTab(({ url }) => {
      if (isRoutePath({ path: url })) {
        return;
      }
      handleOpenUrlByPreference(url);
    });
  }, [browserTabIds, handleOpenUrlByPreference]);
  const handleSelectStorageBrowserPath =
    useCallback<ThreadStoragePathSelectHandler>(
      (path) => {
        openStorageFile({
          lineRange: null,
          path,
        });
      },
      [openStorageFile],
    );
  const storageBrowserController = useThreadStorageBrowser({
    files: threadStorageFiles?.files,
    onSelectPath: handleSelectStorageBrowserPath,
    selectedPath: activeStorageFilePath,
  });
  const [storedConversationCollapsed, setStoredConversationCollapsed] = useAtom(
    getThreadConversationCollapsedAtom(threadId),
  );
  const isConversationCollapsed = storedConversationCollapsed;
  const toggleConversationCollapse = useCallback(() => {
    setStoredConversationCollapsed((collapsed) => !collapsed);
  }, [setStoredConversationCollapsed]);
  const handleMergeBasePickerOpenChange =
    useCallback<MergeBasePickerOpenChangeHandler>(
      (open) => {
        if (open) {
          setRequestedMergeBaseEnvId(currentMergeBaseEnvId);
        }
      },
      [currentMergeBaseEnvId],
    );
  const handleSecondaryPanelChange = useCallback<SecondaryPanelChangeHandler>(
    (panel) => {
      clearActiveFileTabs();
      openSecondaryPanel(panel);
    },
    [clearActiveFileTabs, openSecondaryPanel],
  );
  const secondaryPanelFixedTabs = useMemo<readonly SecondaryPanelFixedTab[]>(
    () =>
      threadFixedViewTabs.map((tab) =>
        tab.kind === "thread-info"
          ? {
              ariaLabel: "Show thread info panel",
              label: "Info",
              leadingVisual: <Icon name="Info" />,
              onSelect: () => handleSecondaryPanelChange("thread-info"),
              tab,
              title: "Thread info",
            }
          : {
              ariaLabel: "Show diff panel",
              label: "Diff",
              leadingVisual: <Icon name="FileDiff" />,
              onSelect: () => handleSecondaryPanelChange("git-diff"),
              tab,
              title: "Diff",
            },
      ),
    [handleSecondaryPanelChange, threadFixedViewTabs],
  );
  const resolveMentionLink = useCallback<PromptMentionLinkResolver>(
    (resource) => {
      if (resource.kind === "thread") {
        const targetProjectId = resource.projectId ?? projectId;
        if (!targetProjectId) return null;
        return () =>
          navigateInPane({
            projectId: targetProjectId,
            threadId: resource.threadId,
          });
      }
      if (resource.kind === "project") {
        return () => navigate(getProjectComposeRoutePath(resource.projectId));
      }
      if (resource.kind !== "path" || resource.entryKind !== "file") {
        return null;
      }
      if (resource.source === "thread-storage") {
        return () =>
          openStorageFile({
            lineRange: null,
            path: resource.path,
          });
      }
      if (!thread?.environmentId) return null;
      return () =>
        openWorkspaceFile({
          lineRange: null,
          path: resource.path,
          source: { kind: "working-tree" },
          statusLabel: null,
        });
    },
    [
      navigate,
      navigateInPane,
      openStorageFile,
      openWorkspaceFile,
      projectId,
      thread?.environmentId,
    ],
  );
  const handleOpenNewTab = useCallback(() => {
    openNewTab();
    openCompactDrawer();
    setShouldAutoFocusNewTab(true);
  }, [openCompactDrawer, openNewTab]);
  useAppCommandHandler("panel.newTab", () => {
    if (!isFocused) return false;
    handleOpenNewTab();
    return true;
  });
  useAppCommandHandler("panel.reopenClosedTab", () => {
    if (!isFocused || !reopenClosedTab()) return false;
    openCompactDrawer();
    return true;
  });
  useAppCommandHandler("file.quickOpen", () => {
    if (!isFocused) return false;
    handleOpenNewTab();
    return true;
  });
  useEffect(() => {
    if (!isFocused) {
      return;
    }
    const desktopInfo = getRoomDesktopInfo();
    if (
      desktopInfo === null ||
      desktopInfo.onAppCommand !== undefined ||
      desktopInfo.onOpenNewTab === undefined
    ) {
      return;
    }
    return desktopInfo.onOpenNewTab(handleOpenNewTab);
  }, [handleOpenNewTab, isFocused]);
  const handleStartTerminal = useCallback(() => {
    if (!canCreateTerminal || createTerminal.isPending || !threadId) {
      return;
    }
    const newTab = createNewTabFixedPanelTab();
    void createTerminal
      .mutateAsync({
        threadId,
        cols: DEFAULT_TERMINAL_COLS,
        rows: DEFAULT_TERMINAL_ROWS,
      })
      .then((session) => {
        closeTab(newTab.id);
        setShouldAutoFocusTerminal(true);
        setActiveFixedTerminal(session.id);
        openCompactDrawer();
      })
      .catch(() => undefined);
  }, [
    canCreateTerminal,
    closeTab,
    createTerminal,
    openCompactDrawer,
    setActiveFixedTerminal,
    threadId,
  ]);
  useAppCommandHandler("terminal.open", () => {
    if (
      !isFocused ||
      !canCreateTerminal ||
      createTerminal.isPending ||
      !threadId
    ) {
      return false;
    }
    handleStartTerminal();
    return true;
  });
  const handleActivateTerminalTab = useCallback(
    (terminalId: string) => {
      setShouldAutoFocusTerminal(true);
      setActiveFixedTerminal(terminalId);
      openCompactDrawer();
    },
    [openCompactDrawer, setActiveFixedTerminal],
  );
  const handleCloseTerminalTab = useCallback(
    (terminalId: string) => {
      if (!threadId) {
        removeFixedTerminalTab(terminalId);
        return;
      }
      closeTerminal.mutate(
        { mode: "force", threadId, terminalId },
        {
          onSuccess: () => {
            removeFixedTerminalTab(terminalId);
          },
        },
      );
    },
    [closeTerminal, removeFixedTerminalTab, threadId],
  );
  const handleCloseWindowRequest = useCallback(() => {
    if (!isSecondaryPanelOpen) {
      return false;
    }
    if (
      activeFixedSecondaryTab !== null &&
      isSecondaryFileTab(activeFixedSecondaryTab)
    ) {
      if (activeFixedSecondaryTab.kind === "terminal") {
        handleCloseTerminalTab(activeFixedSecondaryTab.terminalId);
      } else {
        closeTab(activeFixedSecondaryTab.id);
      }
      return true;
    }
    closeSecondaryPanel();
    return true;
  }, [
    activeFixedSecondaryTab,
    closeSecondaryPanel,
    closeTab,
    handleCloseTerminalTab,
    isSecondaryPanelOpen,
  ]);
  useAppCommandHandler("panel.toggle", () => {
    if (!isFocused) return false;
    toggleSecondaryPanel();
    return true;
  });
  useAppCommandHandler("panel.close", () => {
    if (!isFocused) return false;
    return handleCloseWindowRequest();
  });
  useAppCommandHandler("diff.toggle", () => {
    if (!isFocused || !canUseGitUi) {
      return false;
    }
    if (isSecondaryPanelOpen && activeFixedSecondaryTab?.kind === "git-diff") {
      closeSecondaryPanel();
    } else {
      openSecondaryPanelDiffPanel();
    }
    return true;
  });
  useEffect(() => {
    if (!isFocused) {
      return;
    }
    const desktopInfo = getRoomDesktopInfo();
    if (
      desktopInfo === null ||
      desktopInfo.onCloseWindowRequest === undefined
    ) {
      return;
    }
    return desktopInfo.onCloseWindowRequest(handleCloseWindowRequest);
  }, [handleCloseWindowRequest, isFocused]);
  const handleChangedFileClick = useCallback(
    (selection: WorkspaceChangedFileSelection) => {
      const openTarget = resolveWorkspaceChangedFileOpenTarget(selection);
      if (openTarget.kind === "preview" && !isCloudGit) {
        openWorkspaceFile({
          lineRange: null,
          path: selection.file.path,
          source: openTarget.source,
          statusLabel: openTarget.statusLabel,
        });
        return;
      }
      openSecondaryPanelDiffFile(selection.file.path);
    },
    [isCloudGit, openSecondaryPanelDiffFile, openWorkspaceFile],
  );
  const cloudTurnRunning =
    isCloudGit &&
    thread !== undefined &&
    isRunningThreadRuntimeDisplayStatus(thread.runtime.displayStatus);
  const cloudAwake = isCloudGit && cloudThreadState.data?.awake === true;
  const workStatusQuery = useEnvironmentWorkStatus(
    gitEnvironmentId,
    isCloudGit ? selectedMergeBaseBranch : requestedMergeBaseBranch,
    {
      enabled:
        canUseGitUi &&
        (environment !== undefined || isCloudGit) &&
        shouldRunDeferredPaneQueries,
      refetchInterval:
        isPaneVisible && isCloudGit && cloudAwake && cloudTurnRunning
          ? 10_000
          : false,
    },
  );
  const workspaceStatusError = workStatusQuery.error;
  const workStatusResponse = workspaceStatusError
    ? undefined
    : workStatusQuery.data;
  const workspaceStatus =
    workStatusResponse?.outcome === "available"
      ? workStatusResponse.workspace
      : undefined;
  const workspaceUnavailable =
    workStatusResponse?.outcome === "unavailable"
      ? workStatusResponse.failure
      : undefined;
  const pullRequestQuery = useEnvironmentPullRequest(thread?.environmentId, {
    enabled:
      canUseGitUi && environment !== undefined && shouldRunDeferredPaneQueries,
  });
  const queryClient = useQueryClient();
  const activeGitEnvironmentId =
    canUseGitUi && isPaneVisible ? gitEnvironmentId : null;
  const prevActiveGitEnvironmentId = useRef(activeGitEnvironmentId);
  const wasFocused = useRef(isFocused);
  const wasCloudTurnRunning = useRef(cloudTurnRunning);
  const wasSecondaryPanelOpen = useRef(isSecondaryPanelOpen);
  const wasCloudAwake = useRef(cloudAwake);
  useEffect(() => {
    const enteredThread =
      activeGitEnvironmentId !== null &&
      prevActiveGitEnvironmentId.current !== activeGitEnvironmentId;
    const paneFocused = !wasFocused.current && isFocused;
    const turnEnded = wasCloudTurnRunning.current && !cloudTurnRunning;
    const panelOpened = !wasSecondaryPanelOpen.current && isSecondaryPanelOpen;
    const woke = !wasCloudAwake.current && cloudAwake;
    prevActiveGitEnvironmentId.current = activeGitEnvironmentId;
    wasFocused.current = isFocused;
    wasCloudTurnRunning.current = cloudTurnRunning;
    wasSecondaryPanelOpen.current = isSecondaryPanelOpen;
    wasCloudAwake.current = cloudAwake;
    if (
      activeGitEnvironmentId &&
      (enteredThread ||
        paneFocused ||
        (isCloudGit && (turnEnded || panelOpened || woke)))
    ) {
      invalidateEnvironmentWorkspaceStateQueries({
        environmentId: activeGitEnvironmentId,
        queryClient,
      });
    }
  }, [
    activeGitEnvironmentId,
    cloudAwake,
    cloudTurnRunning,
    isCloudGit,
    isFocused,
    isSecondaryPanelOpen,
    queryClient,
  ]);
  const pullRequest = getEnvironmentPullRequestFromResponse(
    pullRequestQuery.data,
  );
  const dismissedPullRequestKey =
    thread && pullRequest ? `${thread.id}:${pullRequest.url}` : null;
  const visibleBannerPullRequest =
    pullRequest &&
    dismissedPullRequestKey !== null &&
    dismissedPullRequestBanners.includes(dismissedPullRequestKey)
      ? null
      : pullRequest;
  const handleDismissPullRequestBanner = useCallback(() => {
    if (!dismissedPullRequestKey) {
      return;
    }
    setDismissedPullRequestBanners((current) => {
      if (current.includes(dismissedPullRequestKey)) {
        return current;
      }
      const next = [...current, dismissedPullRequestKey];
      return next.length > MAX_DISMISSED_PULL_REQUEST_BANNERS
        ? next.slice(-MAX_DISMISSED_PULL_REQUEST_BANNERS)
        : next;
    });
  }, [dismissedPullRequestKey, setDismissedPullRequestBanners]);
  const threadEnvironmentId = thread?.environmentId;
  const handlePullRequestReady = useCallback(async () => {
    if (!threadEnvironmentId) {
      return;
    }
    const toastId = appToast.loading("Marking pull request ready");
    try {
      const response = await requestEnvironmentAction.mutateAsync({
        id: threadEnvironmentId,
        action: "pull_request_ready",
      });
      if (response.action !== "pull_request_ready") {
        appToast.error("Failed to update pull request", {
          id: toastId,
          description: "Expected pull request ready action response.",
        });
        return;
      }
      appToast.success(response.message, { id: toastId });
    } catch (error) {
      appToast.error("Failed to update pull request", {
        id: toastId,
        description: getMutationErrorMessage({
          error,
          fallbackMessage: "Pull request was not updated",
        }),
      });
    }
  }, [requestEnvironmentAction, threadEnvironmentId]);
  const handlePullRequestDraft = useCallback(async () => {
    if (!threadEnvironmentId) {
      return;
    }
    const toastId = appToast.loading("Converting pull request to draft");
    try {
      const response = await requestEnvironmentAction.mutateAsync({
        id: threadEnvironmentId,
        action: "pull_request_draft",
      });
      if (response.action !== "pull_request_draft") {
        appToast.error("Failed to update pull request", {
          id: toastId,
          description: "Expected pull request draft action response.",
        });
        return;
      }
      appToast.success(response.message, { id: toastId });
    } catch (error) {
      appToast.error("Failed to update pull request", {
        id: toastId,
        description: getMutationErrorMessage({
          error,
          fallbackMessage: "Pull request was not updated",
        }),
      });
    }
  }, [requestEnvironmentAction, threadEnvironmentId]);
  const handlePullRequestMerge = useCallback(
    async (method: PullRequestMergeMethod) => {
      if (!threadEnvironmentId) {
        return;
      }
      setPullRequestMergeMethod(method);
      const toastId = appToast.loading(getPullRequestMergeLoadingTitle(method));
      try {
        const response = await requestEnvironmentAction.mutateAsync({
          id: threadEnvironmentId,
          action: "pull_request_merge",
          options: { method },
        });
        if (response.action !== "pull_request_merge") {
          appToast.error("Failed to merge pull request", {
            id: toastId,
            description: "Expected pull request merge action response.",
          });
          return;
        }
        appToast.success(response.message, { id: toastId });
      } catch (error) {
        appToast.error("Failed to merge pull request", {
          id: toastId,
          description: getMutationErrorMessage({
            error,
            fallbackMessage: "Pull request was not merged",
          }),
        });
      }
    },
    [
      requestEnvironmentAction,
      setPullRequestMergeMethod,
      threadEnvironmentId,
    ],
  );
  const workspaceBranch = workspaceStatus?.branch;
  const workspaceChangedFilesSection = useMemo(
    () => selectWorkspaceChangedFilesSection(workspaceStatus),
    [workspaceStatus],
  );
  const workingTreeChangedFilesSection = useMemo(() => {
    if (
      workspaceChangedFilesSection === null ||
      workspaceChangedFilesSection.kind === "committed"
    ) {
      return null;
    }
    return workspaceChangedFilesSection;
  }, [workspaceChangedFilesSection]);
  const { isLocalDaemonHost } = useHostDaemon();
  const threadEnvironmentIsLocal = environment
    ? isLocalDaemonHost(environment.hostId)
    : false;
  const environmentDisplayHostContext = useMemo<EnvironmentDisplayHostContext>(
    () => ({
      locality: threadEnvironmentIsLocal ? "local" : "remote",
      identity: threadEnvironmentHost
        ? {
            name: threadEnvironmentHost.name,
            connected: threadEnvironmentHost.status === "connected",
          }
        : null,
    }),
    [threadEnvironmentIsLocal, threadEnvironmentHost],
  );
  const workspacePreviewRootPath = environment?.path ?? null;
  const threadOpenContext = resolveEnvironmentOpenContext({
    environment,
    serverOrigin: window.location.origin,
    threadEnvironmentIsLocal,
  });
  const {
    canOpenPreferredDirectoryTarget,
    canOpenPreferredFileTarget,
    canRevealInFinder,
    directoryOpenTargets,
    fileOpenTargets,
    openPathInDirectoryTarget,
    openPathInFileTarget,
    openPathInPreferredDirectoryTarget,
    openPathInPreferredFileTarget,
    preferredDirectoryTarget,
    revealPathInFinder,
  } = useLocalOpenTargets({
    enabled: isPaneVisible && threadOpenContext !== null,
    ...(threadOpenContext ? { openContext: threadOpenContext } : {}),
  });
  const threadOrigin: ThreadOrigin | null = useMemo(() => {
    const relatedThreadId =
      threadOriginKind !== null ? threadSourceThreadId : thread?.parentThreadId;
    if (!thread || !relatedThreadId) return null;
    // Show the marker only at the real start of the timeline. Skip it when the
    // first message came from the related thread: that message already names it.
    if (
      hasOlderTimelineRows ||
      (timelineLoading && timelineRows.length === 0) ||
      findFirstUserRow(timelineRows)?.senderThreadId === relatedThreadId
    ) {
      return null;
    }
    const relationship = isSideChatThread
      ? "side-chat"
      : threadOriginKind === "fork"
        ? "fork"
        : "parent";
    const relatedThread =
      relationship === "parent" ? parentThread : sourceThread;
    const href = getThreadRoutePath({
      projectId: relatedThread?.projectId ?? thread.projectId,
      threadId: relatedThreadId,
    });
    if (relatedThread === undefined) {
      return { title: relatedThreadId.slice(0, 8), href, relationship };
    }
    if (
      relatedThread.archivedAt !== null ||
      relatedThread.deletedAt !== null ||
      (relationship !== "parent" &&
        relatedThread.projectId !== thread.projectId)
    ) {
      return null;
    }
    return { title: getThreadDisplayTitle(relatedThread), href, relationship };
  }, [
    hasOlderTimelineRows,
    isSideChatThread,
    parentThread,
    sourceThread,
    thread,
    threadOriginKind,
    threadSourceThreadId,
    timelineLoading,
    timelineRows,
  ]);
  const pendingChildThreads: readonly ChildThreadPendingAttentionSource[] =
    useMemo(
      () =>
        (childThreadSubsetQuery.data ?? [])
          .filter(
            (entry) => entry.originKind === null && entry.hasPendingInteraction,
          )
          .map((entry) => ({
            id: entry.id,
            title: getThreadDisplayTitle(entry),
            href: getThreadRoutePath({
              projectId: entry.projectId,
              threadId: entry.id,
            }),
            hasPendingInteraction: true,
          })),
      [childThreadSubsetQuery.data],
    );
  const childPendingInteractions = useChildThreadPendingAttention(
    pendingChildThreads,
    { enabled: isPaneVisible },
  );
  const isThreadTimelinePending = timelineLoading && timelineRows.length === 0;
  useThreadOpenTiming(
    threadId,
    thread !== undefined && !isThreadTimelinePending,
    isPaneVisible,
  );
  const perfPanelKind = isSecondaryPanelOpen
    ? (openFixedSecondaryTab?.kind ?? "open")
    : "none";
  useEffect(() => {
    if (!isPaneVisible) return;
    setPerfUiState({ panel: perfPanelKind });
  }, [isPaneVisible, perfPanelKind]);
  useThreadReadTracking({
    active: isPaneVisible,
    markThreadRead,
    thread,
  });
  const {
    effectiveMergeBaseBranch,
    handleMergeBaseBranchChange,
    showBranchComparisonUi,
    showMergeBase,
  } = useEnvironmentMergeBase({
    environment,
    selectedMergeBaseBranch,
    setSelectedMergeBaseBranch,
    thread,
    updateEnvironment,
    workspaceStatus,
  });
  const gitActions = useThreadGitActions({
    environment,
    requestEnvironmentAction,
    thread,
    workspaceStatus,
  });
  const parentThreadId = thread?.parentThreadId;
  const parentThreadDisplayName =
    parentThread?.title && parentThread.title.trim().length > 0
      ? parentThread.title
      : parentThreadId;
  const handleAssignParent = useCallback(
    (nextParentThreadId: string | null) => {
      if (!thread || updateThread.isPending) {
        return;
      }

      updateThread.mutate({
        id: thread.id,
        parentThreadId: nextParentThreadId,
      });
    },
    [thread, updateThread],
  );
  const handleTimelineLocalFileLinkResolution = useCallback(
    (
      resolution: ThreadLocalFileLinkResolution,
      options?: ThreadSecondaryPanelFileOpenOptions,
    ) => {
      if (resolution.kind === "app-route") {
        return false;
      }
      if (resolution.kind === "error") {
        appToast.error("Failed to open file locally", {
          description: resolution.description,
        });
        return true;
      }

      if (resolution.kind === "reveal-folder") {
        // A folder reveals in this computer's file manager, which a Cloud thread's folder is not on.
        if (isCloudThread) {
          appToast.error("Cloud thread folders can't open on this computer");
          return true;
        }
        void openPathInDirectoryTarget({
          lineNumber: null,
          path: resolution.path,
          rememberTarget: false,
          targetId:
            directoryOpenTargets.find(
              (target) => target.kind === "file-manager",
            )?.id ?? "file-manager",
        });
        return true;
      }

      if (resolution.kind === "open-workspace-path") {
        openWorkspaceFile(
          {
            lineRange: resolution.request.lineRange,
            path: resolution.request.relativePath,
            source: { kind: "working-tree" },
            statusLabel: null,
          },
          options,
        );
        return true;
      }

      if (resolution.kind === "open-thread-storage-path") {
        openStorageFile(
          {
            lineRange: resolution.request.lineRange,
            path: resolution.request.relativePath,
          },
          options,
        );
        return true;
      }

      openHostFile(
        {
          lineRange: resolution.request.lineRange,
          path: resolution.request.path,
        },
        options,
      );
      return true;
    },
    [
      directoryOpenTargets,
      isCloudThread,
      openHostFile,
      openPathInDirectoryTarget,
      openStorageFile,
      openWorkspaceFile,
    ],
  );
  const openTimelineLocalFileLink = useCallback(
    (
      link: ThreadTimelineLocalFileLink,
      options?: ThreadSecondaryPanelFileOpenOptions,
    ) => {
      const resolution = resolveThreadLocalFileLink({
        hostFileLinksAvailable,
        link,
        threadStorageRootPath,
        workspaceRootPath: workspacePreviewRootPath,
      });

      if (
        resolution.kind !== "open-host-path" ||
        threadStorageRootPath !== null ||
        isCloudThread
      ) {
        return handleTimelineLocalFileLinkResolution(resolution, options);
      }

      void refetchThreadStorageFiles()
        .then((result) => {
          const resolvedThreadStorageRootPath =
            result.data?.storageRootPath ?? null;
          if (resolvedThreadStorageRootPath === null) {
            appToast.error("Failed to open file locally", {
              description: "Thread storage path is not available yet.",
            });
            return;
          }

          const resolvedResolution = resolveThreadLocalFileLink({
            hostFileLinksAvailable: true,
            link,
            threadStorageRootPath: resolvedThreadStorageRootPath,
            workspaceRootPath: workspacePreviewRootPath,
          });
          handleTimelineLocalFileLinkResolution(resolvedResolution, options);
        })
        .catch((error: Error) => {
          appToast.error("Failed to open file locally", {
            description: error.message,
          });
        });

      return true;
    },
    [
      handleTimelineLocalFileLinkResolution,
      hostFileLinksAvailable,
      isCloudThread,
      refetchThreadStorageFiles,
      threadStorageRootPath,
      workspacePreviewRootPath,
    ],
  );
  // A click on an extensionless file:// link previews the file, unless this Local thread's host says
  // it's a folder: then it reveals it (#4190).
  const handleOpenTimelineLocalFileLink = useCallback(
    (
      link: ThreadTimelineLocalFileLink,
      options?: ThreadSecondaryPanelFileOpenOptions,
    ) => {
      if (
        !asksHostIfFolder({
          cloud: isCloudThread,
          hostFileLinksAvailable,
          link,
          threadStorageRootPath,
          viewerChosen: options !== undefined,
          workspaceRootPath: workspacePreviewRootPath,
        })
      ) {
        return openTimelineLocalFileLink(link, options);
      }
      void isThreadHostFolder(threadId, link.path).then((folder) =>
        openTimelineLocalFileLink(folder ? { ...link, folder: true } : link),
      );
      return true;
    },
    [
      hostFileLinksAvailable,
      isCloudThread,
      openTimelineLocalFileLink,
      threadId,
      threadStorageRootPath,
      workspacePreviewRootPath,
    ],
  );
  const handleAutoOpenImage = useCallback(
    (link: ThreadTimelineLocalFileLink): boolean => {
      const { kind } = resolveThreadLocalFileLink({
        hostFileLinksAvailable,
        link,
        threadStorageRootPath,
        workspaceRootPath: workspacePreviewRootPath,
      });
      if (
        kind === "open-workspace-path" ||
        kind === "open-thread-storage-path" ||
        kind === "open-host-path"
      ) {
        return handleOpenTimelineLocalFileLink(link, { viewer: "builtin" });
      }
      return false;
    },
    [
      handleOpenTimelineLocalFileLink,
      hostFileLinksAvailable,
      threadStorageRootPath,
      workspacePreviewRootPath,
    ],
  );
  useAutoOpenGeneratedImages({
    enabled: isFocused && !renderSecondaryPanelAsDrawer,
    isThreadStatusFresh:
      hasThreadDetailBootstrapSettled &&
      !threadDetailBootstrapQuery.isFetching &&
      !isFetching &&
      !isPlaceholderData,
    openImage: handleAutoOpenImage,
    rows: timelineLoading ? null : timelineRows,
    threadId,
    threadStatus: thread?.runtime.displayStatus ?? null,
    workspaceRootPath: timelineWorkspaceRootPath ?? null,
  });
  const handleOpenTimelineLink = useCallback<ThreadTimelineLinkHandler>(
    ({ href }) => handleOpenUrlByPreference(href),
    [handleOpenUrlByPreference],
  );
  const handleTimelineTitleAction = useCallback<TimelineTitleActionResolver>(
    (action) => {
      switch (action.kind) {
        case "open-file-diff":
          return () => {
            openSecondaryPanelDiffFile(action.path);
          };
        case "open-file": {
          const path = readRowFilePath(action.path, action.cwd || timelineWorkspaceRootPath);
          return path
            ? () => void handleOpenTimelineLocalFileLink({ lineRange: null, path })
            : null;
        }
        case "open-plugin-side-chat":
          return () => {
            handleOpenTimelinePluginPanel({
              pluginId: SIDE_CHAT_PLUGIN_ID,
              actionId: SIDE_CHAT_PLUGIN_PANEL_ACTION_ID,
              params: { threadId: action.threadId, sourceThreadId: threadId },
            });
          };
        default:
          return assertNever(action);
      }
    },
    [
      handleOpenTimelineLocalFileLink,
      handleOpenTimelinePluginPanel,
      openSecondaryPanelDiffFile,
      threadId,
      timelineWorkspaceRootPath,
    ],
  );
  const metadataStorage = useMemo(
    () =>
      resolvedThreadEnvironmentHost?.status === "connected"
        ? {
            controller: storageBrowserController,
            filesError: threadStorageFilesError,
            isFilesLoading: isThreadStorageFilesLoading,
          }
        : undefined,
    [
      isThreadStorageFilesLoading,
      resolvedThreadEnvironmentHost?.status,
      storageBrowserController,
      threadStorageFilesError,
    ],
  );
  const handleOpenFileInEditor = useMemo(
    () =>
      buildOpenInEditorHandler({
        rootPath: workspacePreviewRootPath,
        canOpenPreferredTarget: canOpenPreferredFileTarget,
        openInPreferredTarget: openPathInPreferredFileTarget,
      }),
    [
      canOpenPreferredFileTarget,
      openPathInPreferredFileTarget,
      workspacePreviewRootPath,
    ],
  );
  const handleOpenStorageFileInEditor = useMemo(
    () =>
      buildOpenInEditorHandler({
        rootPath: threadStorageRootPath,
        canOpenPreferredTarget: canOpenPreferredFileTarget,
        openInPreferredTarget: openPathInPreferredFileTarget,
      }),
    [
      canOpenPreferredFileTarget,
      openPathInPreferredFileTarget,
      threadStorageRootPath,
    ],
  );
  const handleOpenHostFileInEditor = useMemo<
    OpenInEditorHandler | undefined
  >(() => {
    // Cloud files are not on this computer; Save to Downloads copies them here instead.
    if (isCloudThread || !canOpenPreferredFileTarget) {
      return undefined;
    }
    return (path) => {
      void openPathInPreferredFileTarget({
        lineNumber: getFilePreviewLineRangeStart({
          lineRange: activeHostFileLineRange,
        }),
        path,
      });
    };
  }, [
    activeHostFileLineRange,
    canOpenPreferredFileTarget,
    isCloudThread,
    openPathInPreferredFileTarget,
  ]);
  const handleRevealInFinder =
    !isCloudThread && canRevealInFinder
      ? (path: string) => void revealPathInFinder({ lineNumber: null, path })
      : undefined;
  const browserHostId = environment?.hostId ?? null;
  const handleOpenInBrowser =
    !isCloudThread && browserHostId !== null
      ? (path: string) => void openHostFileInBrowser(browserHostId, path)
      : undefined;
  const workspaceOpenPath = resolveThreadWorkspaceOpenPath({
    canOpenWorkspace: canOpenPreferredDirectoryTarget,
    environment,
    hasWorkspaceOpenTargets: directoryOpenTargets.length > 0,
  });
  usePublishThreadPanelOpener(handleOpenTimelinePluginPanel, isFocused);
  useAppCommandHandler("workspace.openPreferred", () => {
    if (!isFocused) return false;
    if (activeWorkspaceFilePath && handleOpenFileInEditor) {
      handleOpenFileInEditor(activeWorkspaceFilePath);
      return true;
    }
    if (activeHostFilePath && handleOpenHostFileInEditor) {
      handleOpenHostFileInEditor(activeHostFilePath);
      return true;
    }
    if (activeStorageFilePath && handleOpenStorageFileInEditor) {
      handleOpenStorageFileInEditor(activeStorageFilePath);
      return true;
    }
    if (workspaceOpenPath && preferredDirectoryTarget) {
      void openPathInPreferredDirectoryTarget({
        lineNumber: null,
        path: workspaceOpenPath,
      });
      return true;
    }
    return false;
  });
  const getLocalFileContextMenuItems = useCallback(
    (link: ThreadTimelineLocalFileLink) => {
      const extension = getFileExtension(link.path);
      const matching =
        extension === null
          ? []
          : pluginFileOpeners.filter((opener) =>
              opener.extensions.includes(extension),
            );
      const lineNumber = getFilePreviewLineRangeStart({
        lineRange: link.lineRange,
      });
      const openTargetItems = fileOpenTargets.map((target) => ({
        id: `open-target:${target.id}`,
        label: buildOpenTargetMenuItemLabel(target),
        onSelect: () => {
          void openPathInFileTarget({
            lineNumber,
            path: link.path,
            rememberTarget: false,
            targetId: target.id,
          });
        },
      }));
      const items: MarkdownLocalFileContextMenuItem[] = [];
      if (openTargetItems.length > 0) {
        items.push({
          id: "open-in",
          items: openTargetItems,
          label: "Open in",
          type: "submenu",
        });
      }
      if (matching.length > 0) {
        if (items.length > 0) {
          items.push({ id: "open-with-separator", type: "separator" });
        }
        items.push(
          {
            id: "builtin",
            label: "Open with built-in preview",
            onSelect: () => {
              handleOpenTimelineLocalFileLink(link, { viewer: "builtin" });
            },
          },
          ...matching.map((opener) => ({
            id: `${opener.pluginId}:${opener.id}`,
            label: `Open with ${opener.title}`,
            onSelect: () => {
              handleOpenTimelineLocalFileLink(link, {
                viewer: { pluginId: opener.pluginId, openerId: opener.id },
              });
            },
          })),
        );
      }
      if (items.length > 0) {
        items.push({ id: "copy-separator", type: "separator" });
      }
      items.push(
        {
          id: "copy-path",
          label: "Copy file path",
          onSelect: () => {
            void copyToClipboardWithToast(link.path, {
              successMessage: "File path copied",
              errorMessage: "Failed to copy file path",
            });
          },
        },
        {
          id: "copy-name",
          label: "Copy file name",
          onSelect: () => {
            void copyToClipboardWithToast(getFileBasename(link.path), {
              successMessage: "File name copied",
              errorMessage: "Failed to copy file name",
            });
          },
        },
      );
      return items;
    },
    [
      fileOpenTargets,
      handleOpenTimelineLocalFileLink,
      openPathInFileTarget,
      pluginFileOpeners,
    ],
  );
  const liveProjectId =
    hasThreadDetailBootstrapSettled &&
    thread &&
    !isPlaceholderData &&
    !isFetching
      ? thread.projectId
      : null;
  const bootstrapProjectId = threadDetailBootstrapQuery.data?.projectId;
  useEffect(() => {
    if (liveProjectId === null || bootstrapProjectId === undefined) return;
    if (bootstrapProjectId === liveProjectId) return;
    moveThreadDetailBootstrap({
      projectId: liveProjectId,
      queryClient,
      threadId,
    });
  }, [bootstrapProjectId, liveProjectId, queryClient, threadId]);
  const movedProjectId =
    liveProjectId !== null && liveProjectId !== projectId
      ? liveProjectId
      : null;
  useEffect(() => {
    if (!movedProjectId) return;
    const moved = { projectId: movedProjectId, threadId };
    setSplitLayout((layout) => {
      const pane = layout && findPane(layout.root, paneId);
      if (!layout || pane?.content.kind !== "thread") return layout;
      if (pane.content.threadId !== threadId) return layout;
      return {
        ...replacePaneContent(layout, paneId, threadPaneContent(moved)),
        focusedPaneId: layout.focusedPaneId,
      };
    });
  }, [movedProjectId, paneId, setSplitLayout, threadId]);
  const handleOpenFilePreview = useCallback<OpenFilePreviewHandler>(
    (relativePath) => {
      if (threadEnvironmentId === null || threadEnvironmentId === undefined) {
        return;
      }
      handleOpenLiveFilePreview({
        target: {
          kind: "workspace",
          environmentId: threadEnvironmentId,
          path: relativePath,
        },
        location: null,
      });
    },
    [handleOpenLiveFilePreview, threadEnvironmentId],
  );

  if (threadQueryState.status === "loading") {
    return isPaneVisible ? (
      <RouteLoadingSkeleton isBoundedPane={isBoundedPane} />
    ) : null;
  }
  if (!thread) {
    if (!isPaneVisible) return null;
    const body =
      error instanceof RoomHttpError
        ? (error.body as {
            message?: unknown;
            error?: { code?: unknown };
          } | null)
        : null;
    const needsComputer =
      body?.error?.code === "needs_mac" ? body.message : null;
    return (
      <PageShell contentClassName="min-h-full items-center justify-center">
        <p className="py-12 text-center text-sm text-destructive">
          {typeof needsComputer === "string"
            ? needsComputer
            : error
              ? "Failed to load thread."
              : "Not found"}
        </p>
      </PageShell>
    );
  }
  const canAssignToParent = isThreadRoot;
  const canTakeOverThread = Boolean(thread.parentThreadId);
  const environmentProvisioningFailure =
    thread.status === "error" && thread.environmentId === null
      ? hasThreadProvisioningFailure(timelineRows)
      : false;
  const providerAuthFailed =
    thread.status === "error" && hasThreadAuthFailure(timelineRows);
  const sessionMissing = hasMissingSession(thread, timelineRows);
  const threadEnvironmentProviderLookup = findEnvironmentDisplayProvider(
    registeredEnvironmentProviders,
    environment?.environmentProviderId ?? null,
  );
  const threadEnvironmentDisplay = environment
    ? formatEnvironmentDisplay({
        environment,
        host: environmentDisplayHostContext,
        providerLookup: threadEnvironmentProviderLookup,
      })
    : undefined;
  const composerEnvironmentChrome = threadEnvironmentDisplay
    ? getEnvironmentSummaryChrome({
        display: threadEnvironmentDisplay,
        providerLookup: threadEnvironmentProviderLookup,
        environmentName: environment?.name ?? null,
        hasMultipleMachines,
        host: resolvedThreadEnvironmentHost,
        machineProviders: registeredMachineProviders,
        isWorktree: environment?.isWorktree,
      })
    : undefined;
  const isThreadOnReusableEnvironment =
    environment !== undefined &&
    environment.status === "ready" &&
    environment.path !== null;
  const onCreateNewThreadInEnvironment =
    isThreadOnReusableEnvironment && projectId && thread.environmentId !== null
      ? createThreadInEnvironment
      : undefined;
  const promptBannerMergeBaseBranch = effectiveMergeBaseBranch;
  const threadBranchName = workspaceBranch?.currentBranch ?? undefined;
  const threadCheckoutDisplay = workspaceStatus
    ? formatWorkspaceCheckoutDisplay({ checkout: workspaceStatus.checkout })
    : undefined;
  const isWorkspaceDeleted = environment?.status === "destroyed";
  // A removed provider environment (e.g. a worktree deleted after archive) is
  // rebuilt on the next send, so keep the composer open for it.
  const isEnvironmentRebuildable =
    environment?.environmentProviderId != null &&
    environment.environmentProviderSelection !== null;
  const threadEnvironmentGoneStatus =
    environment?.status === "destroyed" && !isEnvironmentRebuildable
      ? environment.status
      : null;
  const threadGitStatusDisplay = getGitStatusDisplay(workspaceStatus, {
    mergeBaseBranch: effectiveMergeBaseBranch,
    showBranchComparison: showBranchComparisonUi,
    error: workspaceStatusError,
    workspaceUnavailable,
    workspaceDeleted: isWorkspaceDeleted,
    workspaceParked: parkedEnvironmentMessage(environment),
  });
  const threadTitle = getThreadDisplayTitle(thread);
  const workspaceOpenActions: ThreadActionsMenuResponsiveAction[] =
    workspaceOpenPath && preferredDirectoryTarget
      ? [
          preferredDirectoryTarget,
          ...directoryOpenTargets.filter(
            (target) => target.id !== preferredDirectoryTarget.id,
          ),
        ].map((target) => ({
          icon: "FolderOpen" as const,
          label: target.label,
          onSelect: async () => {
            if (target.id === preferredDirectoryTarget.id) {
              await openPathInPreferredDirectoryTarget({
                lineNumber: null,
                path: workspaceOpenPath,
              });
              return;
            }
            await openPathInDirectoryTarget({
              lineNumber: null,
              path: workspaceOpenPath,
              rememberTarget: true,
              targetId: target.id,
            });
          },
        }))
      : [];
  // The last-used app gets one row; every other app goes in an "Open in" submenu.
  const [preferredOpenAction, ...otherOpenActions] = workspaceOpenActions;
  const responsiveWorkspaceActions: ThreadActionsMenuResponsiveAction[] =
    preferredOpenAction
      ? [
          { ...preferredOpenAction, label: `Open in ${preferredOpenAction.label}` },
          ...(otherOpenActions.length > 0
            ? [{ icon: "FolderOpen" as const, label: "Open in", children: otherOpenActions }]
            : []),
        ]
      : [];
  const responsiveGitActions: ThreadActionsMenuResponsiveAction[] =
    gitActions.threadHeaderGitActions.map((action) => ({
      icon: "GitBranch" as const,
      label: action.label,
      onSelect: () => {
        gitActions.threadGitActionDialog.onOpen(action.target);
      },
    }));
  // A phone's header keeps its room for the title: Report a bug moves into the ⋯ menu.
  const responsiveHeaderActions = [
    ...responsiveWorkspaceActions,
    ...responsiveGitActions,
    ...(renderSecondaryPanelAsDrawer
      ? [{ icon: "Bug" as const, label: "Report a bug", onSelect: reportBug }]
      : []),
  ];
  // On a phone it would cover the messages. Each message has its own side chat button there.
  const startSideChat =
    isSideChatThread || renderSecondaryPanelAsDrawer || lock
      ? undefined
      : sideChatAction?.onSelect;
  const timelineHeader = (
    <ThreadDetailHeader
      actionsMenu={
        <ThreadActionsMenu
          thread={thread}
          triggerClassName={HEADER_ICON_BUTTON_CLASS}
          responsiveActions={responsiveHeaderActions}
        />
      }
      childPillLabel={
        isSideChatThread ? "side chat" : parentThreadId ? "child" : null
      }
      isSecondaryPanelOpen={isSecondaryPanelOpen}
      onClosePane={onRequestClose ?? undefined}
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
          {renderSecondaryPanelAsDrawer ? null : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs text-muted-foreground opacity-35 transition-[color,background-color,opacity] hover:text-foreground hover:opacity-100 focus-visible:opacity-100"
              onClick={reportBug}
            >
              <Icon name="Bug" className="size-3.5" />
              Report a bug
            </Button>
          )}
          {lock ? null : <ThreadShareButton key={thread.id} threadId={thread.id} />}
        </>
      }
      threadId={thread.id}
      threadPurpose={thread.purpose ?? null}
      threadTitle={threadTitle}
    />
  );
  const composerFooter = (
    <ThreadDetailPromptArea
      activeBackgroundAgentCount={thread.activeBackgroundAgentCount}
      canUseGitUi={canUseGitUi}
      contextWindowUsage={contextWindowUsage}
      environmentCheckout={threadCheckoutDisplay}
      environmentCompactLabel={composerEnvironmentChrome?.environmentCompactLabel}
      environmentHost={composerEnvironmentChrome?.environmentHost}
      environmentIcon={composerEnvironmentChrome?.environmentIcon}
      environmentLabel={composerEnvironmentChrome?.environmentLabel}
      environmentMachineProvider={composerEnvironmentChrome?.environmentMachineProvider}
      environmentProviderName={composerEnvironmentChrome?.environmentProviderName}
      environmentGoneStatus={threadEnvironmentGoneStatus}
      environmentHostId={environment?.hostId}
      isEnvironmentActionPending={requestEnvironmentAction.isPending}
      onCreateNewThreadInEnvironment={onCreateNewThreadInEnvironment}
      onPullRequestMerge={handlePullRequestMerge}
      onPullRequestDraft={handlePullRequestDraft}
      onPullRequestReady={handlePullRequestReady}
      onDismissPullRequest={handleDismissPullRequestBanner}
      pullRequestMergeMethod={pullRequestMergeMethod}
      onChangedFileClick={handleChangedFileClick}
      projectId={projectId}
      providerAuthFailed={providerAuthFailed}
      sessionMissing={sessionMissing}
      resolveMentionLink={resolveMentionLink}
      workspaceChangedFilesSection={
        canUseGitUi ? workspaceChangedFilesSection : null
      }
      workspaceStatusPending={
        canUseGitUi && (environmentQuery.isLoading || workStatusQuery.isLoading)
      }
      contextBannerMergeBase={
        canUseGitUi && showMergeBase && promptBannerMergeBaseBranch
          ? {
              branch: promptBannerMergeBaseBranch,
              branchRef: selectedMergeBaseBranchRef,
              options: mergeBaseBranchOptions,
              remoteOptions: mergeBaseRemoteBranchOptions,
              optionsLoading: isLoadingMergeBaseBranchOptions,
              onChange: handleMergeBaseBranchChange,
              onPickerOpenChange: handleMergeBasePickerOpenChange,
              onSearchQueryChange: setMergeBaseBranchSearchQuery,
            }
          : null
      }
      composerFocusRequestNonce={composerFocusRequestNonce}
      sendMessage={sendMessage}
      sentMessageEdit={sentMessageEdit}
      steerActiveThreadOnEnter={
        systemConfigQuery.data?.generalSettings.steerActiveThreadOnEnter ??
        defaultAppSettings.steerActiveThreadOnEnter
      }
      pendingInteractions={pendingInteractions}
      pendingInteractionsInitialLoading={pendingInteractionsInitialLoading}
      queuedMessageCount={thread.queuedMessageCount}
      pendingTodos={pendingTodos}
      activePromptMode={activePromptMode}
      goal={goal}
      modelFallback={modelFallback}
      activeWorkflows={activeWorkflows}
      activeBackgroundCommands={activeBackgroundCommands}
      childPendingInteractions={childPendingInteractions}
      pullRequest={visibleBannerPullRequest}
      promptSuggestionTurnKey={
        timelineLoading && timelineRows.length === 0
          ? null
          : (timelineRows.at(-1)?.sourceSeqEnd ?? 0)
      }
      thread={thread}
    />
  );
  const renderSecondaryTabContent = (
    tab: SecondaryFileFixedPanelTab,
  ): ReactNode => {
    switch (tab.kind) {
      case "browser":
        return null;
      case "terminal":
        return (
          <LazyThreadTerminalPanel
            autoFocus={
              isPaneVisible &&
              tab.id === activeFixedSecondaryTabId &&
              shouldAutoFocusTerminal
            }
            canCreateTerminal={canCreateTerminal}
            isPanelOpen={isSecondaryPanelOpen}
            isPanelPersistedOpen={isPersistedSecondaryPanelOpen}
            onAutoFocusHandled={handleTerminalAutoFocusHandled}
            onOpenLink={handleOpenTimelineLink}
            onSelectionAddToChat={handleSelectionAddToChat}
            syncThreadId={thread.id}
            target={{ kind: "thread", threadId: thread.id }}
            terminalId={tab.terminalId}
          />
        );
      case "new-tab":
        return (
          <LazyNewTabPage
            autoFocus={
              isPaneVisible &&
              tab.id === activeFixedSecondaryTabId &&
              shouldAutoFocusNewTab
            }
            projectId={projectId ?? undefined}
            environmentId={thread.environmentId ?? null}
            currentThreadId={thread.id}
            onAutoFocusHandled={handleNewTabAutoFocusHandled}
            onSelect={handleSelectFileSearchResult}
            onOpenBrowser={() => {
              activateTab(tab.id);
              openBrowserTabAndReveal();
            }}
            onStartTerminal={
              canCreateTerminal
                ? () => {
                    activateTab(tab.id);
                    handleStartTerminal();
                  }
                : undefined
            }
            pluginActions={pluginPanelActions}
          />
        );
      case "workspace-file-preview": {
        const copyPath = resolveAbsoluteFilePath({
          path: tab.path,
          rootPath: workspacePreviewRootPath,
        });
        return (
          <LazyWorkspaceFilePreviewTabContent
            activePath={tab.path}
            copyPath={copyPath}
            environmentId={tab.environmentId}
            hostFallbackPath={
              !isCloudThread && tab.environmentId === thread.environmentId
                ? copyPath
                : null
            }
            isPanelOpen={isSecondaryPanelOpen}
            lineRange={tab.lineRange}
            markdownLinkRouting={buildMarkdownPreviewLinkRouting({
              baseDir: copyPath
                ? getAbsoluteDirname({ path: copyPath })
                : undefined,
              onOpenLink: handleOpenTimelineLink,
              onOpenLocalFileLink: handleOpenTimelineLocalFileLink,
              rootPath: timelineWorkspaceRootPath ?? null,
            })}
            onOpenInEditor={handleOpenFileInEditor}
            onRevealInFinder={handleRevealInFinder}
            onOpenInBrowser={handleOpenInBrowser}
            onSelectionAddToChat={handleSelectionAddToChat}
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
            isPanelOpen={isSecondaryPanelOpen}
            lineRange={tab.lineRange}
            markdownLinkRouting={buildMarkdownPreviewLinkRouting({
              baseDir,
              onOpenLink: handleOpenTimelineLink,
              onOpenLocalFileLink: handleOpenTimelineLocalFileLink,
              // A Cloud thread's checkout contains its links too; the handler still opens them as host files.
              rootPath: resolveHostFilePreviewLinkRootPath({
                baseDir,
                threadStorageRootPath,
                workspaceRootPath: timelineWorkspaceRootPath ?? null,
              }),
            })}
            onOpenInEditor={handleOpenHostFileInEditor}
            onRevealInFinder={handleRevealInFinder}
            onOpenInBrowser={handleOpenInBrowser}
            onDownload={isCloudThread ? openCloudFile : undefined}
            onSelectionAddToChat={handleSelectionAddToChat}
            threadId={thread.id}
          />
        );
      }
      case "thread-storage-file-preview": {
        const copyPath = resolveAbsoluteFilePath({
          path: tab.path,
          rootPath: threadStorageRootPath,
        });
        return (
          <LazyThreadStorageFilePreviewTabContent
            activePath={tab.path}
            copyPath={copyPath}
            isPanelOpen={isSecondaryPanelOpen}
            lineRange={tab.lineRange}
            markdownLinkRouting={buildMarkdownPreviewLinkRouting({
              baseDir: copyPath
                ? getAbsoluteDirname({ path: copyPath })
                : undefined,
              onOpenLink: handleOpenTimelineLink,
              onOpenLocalFileLink: handleOpenTimelineLocalFileLink,
              rootPath: threadStorageRootPath,
            })}
            onOpenInEditor={handleOpenStorageFileInEditor}
            onRevealInFinder={handleRevealInFinder}
            onOpenInBrowser={handleOpenInBrowser}
            onSelectionAddToChat={handleSelectionAddToChat}
            threadId={thread.id}
          />
        );
      }
      case "plugin-panel": {
        const originalTab = createFileOpenerOriginalTab(tab);
        const fileOpenerOriginal =
          originalTab === null
            ? undefined
            : renderSecondaryTabContent(originalTab);
        return (
          <ThreadTimelineNavigationProvider
            environmentId={thread.environmentId}
            onOpenLink={handleOpenTimelineLink}
            onOpenLocalFileLink={handleOpenTimelineLocalFileLink}
            resolveMentionLink={resolveMentionLink}
            threadId={thread.id}
            workspaceRootPath={timelineWorkspaceRootPath}
          >
            <PluginPanelTabContent
              tab={tab}
              context={{ kind: "thread", threadId: thread.id }}
              fileOpenerOriginal={fileOpenerOriginal}
            />
          </ThreadTimelineNavigationProvider>
        );
      }
    }
  };
  const panelTabs = buildSecondaryPanelTabs({
    tabs: syncedOrderedSecondaryFileTabs,
    pluginActions: pluginThreadPanelActions,
    terminalsById,
    activateTab: handleActivateFileTab,
    closeTab,
    activateTerminal: handleActivateTerminalTab,
    closeTerminal: handleCloseTerminalTab,
    renderContent: renderSecondaryTabContent,
    renderWorkspaceFileIcon: (path) => (
      <WorkspaceFileTabIcon path={path} threadId={threadId} />
    ),
  });
  const threadDetailContent = (
    <MarkdownLocalFileContextMenuContext.Provider
      value={getLocalFileContextMenuItems}
    >
      <BrowserTabLifecycleObserver
        browserTabs={browserTabs}
        threadId={thread.id}
      />
      <UrlOpenRoutingProvider
        openInAppBrowser={
          canOpenUrlsInAppBrowser ? openBrowserTabAndReveal : null
        }
      >
        <AppNavigationHostProvider capabilities={appNavigationCapabilities}>
          <ThreadDetailSecondaryContent
            footer={composerFooter}
            header={
              <>
                {timelineHeader}
                {showSubagentBar ? (
                  <SubagentBar
                    childThreads={childThreadSubsetQuery.data ?? []}
                    reserveRight={startSideChat != null}
                  />
                ) : null}
              </>
            }
            isMetadataLoading={environmentQuery.isLoading}
            isSecondaryPanelOpen={isSecondaryPanelOpen}
            isConversationCollapsed={isConversationCollapsed}
            isBoundedPane={isBoundedPane}
            lock={lock}
            onToggleSecondaryPanel={toggleSecondaryPanel}
            onToggleConversationCollapse={toggleConversationCollapse}
            renderHostedPanel={(panel) => (
              <MarkdownLocalFileContextMenuContext.Provider
                value={getLocalFileContextMenuItems}
              >
                <UrlOpenRoutingProvider
                  openInAppBrowser={
                    canOpenUrlsInAppBrowser ? openBrowserTabAndReveal : null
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
              parentThreadDisplayName: parentThreadDisplayName ?? null,
              parentThreads,
              canAssignToParent,
              canTakeOverThread,
              isLoadingParentThreads: parentThreadSubsetQuery.isLoading,
              isParentThreadsError: parentThreadSubsetQuery.isError,
              environment: environment ?? null,
              environmentProvisioningFailure,
              environmentDisplayHost: environmentDisplayHostContext,
              cloudWorkspacePath: isCloudGit
                ? (cloudWorkspace.data?.path ?? null)
                : undefined,
              workspaceStatus,
              workspaceStatusError: workspaceStatusError ?? null,
              workspaceUnavailable,
              pullRequest,
              selectedMergeBaseBranch,
              mergeBaseBranchRef: selectedMergeBaseBranchRef,
              mergeBaseBranchOptions,
              mergeBaseRemoteBranchOptions,
              isLoadingMergeBaseBranchOptions,
              updateThreadPending:
                updateThread.isPending || updateEnvironment.isPending,
              storage: metadataStorage,
              onAssignParent: handleAssignParent,
              onParentSelectorOpenChange: handleParentSelectorOpenChange,
              onRetryParentThreads: handleRetryParentThreads,
              onMergeBaseBranchChange: handleMergeBaseBranchChange,
              onMergeBasePickerOpenChange: handleMergeBasePickerOpenChange,
              onMergeBaseBranchSearchQueryChange: setMergeBaseBranchSearchQuery,
              onChangedFileClick: canUseGitUi
                ? handleChangedFileClick
                : undefined,
              onCommitClick: canUseGitUi
                ? openSecondaryPanelCommitDiff
                : undefined,
            }}
            secondaryPanel={{
              activeTab: activeFixedSecondaryTab,
              canUseGitUi,
              gitDiffTabStatus,
              environmentId: gitEnvironmentId ?? undefined,
              workspaceRootPath: environment?.path,
              tabs: panelTabs,
              fixedTabs: secondaryPanelFixedTabs,
              splitPanelStateId: thread.id,
              renderBrowserDeck,
              isOpen: isSecondaryPanelOpen,
              onClose: closeSecondaryPanel,
              onCollapse: closeSecondaryPanel,
              onClearPendingGitDiffIntent: clearPendingGitDiffIntent,
              onOpenFileInEditor: isCloudGit ? undefined : handleOpenFileInEditor,
              onTabReorder: reorderTab,
              onOpenNewTab: handleOpenNewTab,
              onRetryGitDiffEligibility: () => {
                void environmentQuery.refetch();
              },
              onOpenFilePreview: isCloudGit ? undefined : handleOpenFilePreview,
              onSelectionAddToChat: handleSelectionAddToChat,
              pendingGitDiffCommitSha,
              pendingGitDiffScrollPath,
              requestedMergeBaseBranch,
              onPanelFocus: touchFixedPanelTabsState,
            }}
            timeline={{
              activeThinking,
              // A Cloud fork starts in its own sandbox, so the local child limit does not apply.
              canSpawnChild:
                thread.canSpawnChild || thread.executionTarget === "cloud",
              contextBoundarySeq,
              threadOriginKind,
              hasOlderTimelineRows,
              hostConnectionNotice,
              leadingContent: threadOrigin ? (
                <ThreadOriginMarker origin={threadOrigin} />
              ) : undefined,
              trailingContent:
                waitingCommands.length > 0 ||
                chatCardInteraction ||
                cloudThreadState.data?.usageLimit ||
                fullDisk ||
                (isCloudThread &&
                  thread.archivedAt === null &&
                  !thread.teleport &&
                  !cloudThreadState.data?.authRequired &&
                  Boolean(thread.projectCopy)) ||
                (thread.providerId === "claude-code" &&
                  thread.archivedAt === null &&
                  ((!isCloudThread && thread.status === "pending") ||
                    (isCloudThread &&
                      cloudThreadState.data?.authRequired === true &&
                      !providerAuthFailed &&
                      !findLatestCloudLoginRowId(displayedTimelineRows)))) ? (
                  <>
                    {/* Running background commands: the agent continues by itself when each ends. */}
                    <BackgroundCommandBubbles rows={waitingCommands} />
                    {/* Out of Cloud Credits: a row where the work stopped (ADR 20261118-214337). */}
                    {cloudThreadState.data?.usageLimit && (
                      <CloudUsageLimitNotice
                        launchCap={cloudThreadState.data.launchCap}
                        onRunLocal={waitsToStart ? runFirstMessageLocally : undefined}
                        className="mt-1 px-2"
                      />
                    )}
                    {fullDisk && (
                      <CloudDiskNotice
                        key={thread.id}
                        chat
                        threadId={thread.id}
                        disk={fullDisk}
                        awake={cloudThreadState.data?.awake}
                        vps={cloudThreadState.data?.vps}
                        messageWaits={(cloudThreadState.data?.pendingDelivery ?? 0) > 0}
                      />
                    )}
                    {isCloudThread &&
                      thread.archivedAt === null &&
                      !thread.teleport &&
                      !cloudThreadState.data?.authRequired &&
                      thread.projectCopy && (
                        <CloudGithubLoginRow
                          key={thread.id}
                          threadId={thread.id}
                          projectCopy={thread.projectCopy}
                          className="mt-1 px-2"
                        />
                      )}
                    {thread.providerId === "claude-code" &&
                      thread.archivedAt === null &&
                      ((!isCloudThread && thread.status === "pending") ||
                        (isCloudThread &&
                          cloudThreadState.data?.authRequired === true &&
                          !providerAuthFailed &&
                          !findLatestCloudLoginRowId(displayedTimelineRows))) && (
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
              isLoadingOlderTimelineRows,
              isThreadTimelinePending,
              timelineError: Boolean(timelineError),
              onForkMessage: isForkAvailable ? handleForkMessage : undefined,
              onEditMessage: canOfferSentMessageEdit
                ? handleEditSentMessage
                : undefined,
              editMessageBlockedReason:
                canOfferSentMessageEdit && sentMessageEditWaitsForBackgroundWork
                  ? "Wait for background work to finish to edit"
                  : undefined,
              inlineMessageEditor,
              onMessageAddToChat: handleSelectionAddToChat,
              onSendToMainMessage: handleSendToMainMessage,
              onSelectionAddToChat: handleSelectionAddToChat,
              onLoadOlderRows: loadOlderTimelineRows,
              onOpenLink: handleOpenTimelineLink,
              onOpenLocalFileLink: handleOpenTimelineLocalFileLink,
              onOpenPluginPanel: handleOpenTimelinePluginPanel,
              onTitleAction: handleTimelineTitleAction,
              projectId,
              resolveMentionLink,
              showOngoingIndicator:
                (activePendingSentMessageEdit !== null ||
                  (thread.status !== "stopping" &&
                    !hasPendingInteraction &&
                    isRunningThreadRuntimeDisplayStatus(
                      thread.runtime.displayStatus,
                    ))) &&
                !fullDisk &&
                !isThreadTimelinePending,
              ongoingIndicatorLabel:
                thread.runtime.displayStatus === "host-reconnecting"
                  ? "Waiting for reconnection"
                  : undefined,
              timelineRows: displayedTimelineRows,
              isStopping:
                thread.status === "stopping" &&
                activePendingSentMessageEdit === null,
              stoppingAnchorAt: thread.updatedAt,
              threadId: thread.id,
              threadRuntimeDisplayStatus: thread.runtime.displayStatus,
              unreadDividerAutoScroll: unreadDividerState.autoScroll,
              unreadDividerPlacement: unreadDividerState.placement,
              workspaceRootPath: timelineWorkspaceRootPath,
            }}
          />
          {canUseGitUi ? (
            <ThreadGitActionDialog
              target={gitActions.threadGitActionDialog.target}
              branchName={threadBranchName}
              gitStatusDisplay={threadGitStatusDisplay}
              changedFilesSection={workingTreeChangedFilesSection}
              onOpenChange={(open) => {
                if (!open) {
                  gitActions.threadGitActionDialog.onClose();
                }
              }}
              onCommit={gitActions.handleCommitThread}
            />
          ) : null}
        </AppNavigationHostProvider>
      </UrlOpenRoutingProvider>
    </MarkdownLocalFileContextMenuContext.Provider>
  );
  return (
    <>
      <ThreadArchiveCommandHandler thread={thread} />
      <ThreadRenameCommandHandler thread={thread} />
      <ThreadPinCommandHandler thread={thread} />
      <ThreadProviderContext.Provider value={threadProviderContextValue}>
        <PluginThreadPanelNavigationProvider
          openThreadPanel={handleOpenTimelinePluginPanel}
        >
          {/* Marks the thread so a plugin can style its own thread (the Director's messages, active or archived). */}
          <div
            className="contents"
            data-thread-view={thread.id}
            data-director-thread={
              isMentionableHiddenThread(thread) ? "true" : undefined
            }
          >
            {threadDetailContent}
          </div>
        </PluginThreadPanelNavigationProvider>
      </ThreadProviderContext.Provider>
    </>
  );
}
