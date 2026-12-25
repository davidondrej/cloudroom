import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useAtom, useStore } from "jotai";
import { useLocation, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useProjectSuggestions } from "@/hooks/queries/cloudroom-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import {
  findLocalPathProjectSourceForHost,
  type EnvironmentStatus,
  type Host,
  type ProviderInfo,
  type ReasoningLevel,
  type ServiceTier,
  type ThreadListEntry,
} from "@cloudroom/domain";
import type {
  SidebarBootstrapResponse,
  TerminalSession,
} from "@cloudroom/server-contract";
import {
  NewThreadComposer,
  type NewThreadComposerState,
  type NewThreadComposerSubmission,
} from "@/components/promptbox/NewThreadComposer";
import { ProviderCliVersionBanner } from "@/components/promptbox/banner/ProviderCliVersionBanner";
import { DesktopUpdateCard } from "@/components/layout/DesktopUpdateBanner";
import {
  FIRST_AGENT_COUNTDOWN_SECONDS,
  claimFirstAgentSubmit,
  reportFirstAgentStep,
  useFirstAgentCountdown,
} from "@/hooks/useFirstAgent";
import {
  buildProviderCliIssue,
  hasProviderCliAction,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import {
  autoStartProviderCliInstall,
  providerCliJobKey,
} from "@/components/provider-cli/provider-cli-install-store";
import {
  GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
  PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
  getThreadRoutePath,
  getProjectComposeRoutePath,
  getRootComposeRoutePath,
} from "@cloudroom/client-core";
import {
  encodeProviderValue,
  encodeReuseValue,
} from "@/components/pickers/environment-picker-value";
import {
  ProjectMachineSetupDialog,
  type ProjectMachineSetupCompletion,
  type ProjectMachineSetupDialogTarget,
} from "@/components/dialogs/ProjectMachineSetupDialog";
import { HEADER_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import { RIGHT_PANEL_TOGGLE_ICON_NAME } from "@/components/right-panel/shell/panel-tokens";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import type { SecondaryPanelPaneRenderContext } from "@/components/right-panel/shell/panel-shell";
import {
  LazyBrowserTabDeck,
  preloadThreadSecondaryPanel,
} from "@/components/right-panel/shell/lazy-chunks";
import type { BrowserAddressFocusRequest } from "@/components/right-panel/tabs/browser-tab";
import { BrowserTabLifecycleObserver } from "@/components/right-panel/tabs/browser-visibility";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { Icon } from "@cloudroom/shared-ui/icon";
import { PageShell } from "@/components/ui/page-shell.js";
import { Button } from "@cloudroom/shared-ui/button";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import type { FileOpenerOverride } from "@/lib/plugins/resolvers";
import { usePluginNewThreadPanelActions } from "@/components/plugin/PluginPanelActions";
import { usePluginSlots } from "@/lib/plugins/slots";
import { useCreateThread } from "@/hooks/mutations/thread-runtime-mutations";
import {
  useCloseTerminal,
  useCloseEnvironmentTerminal,
  useCreateTerminal,
  useCreateEnvironmentTerminal,
  useEnvironmentTerminals,
  useTerminals,
} from "@/hooks/queries/thread-terminal-queries";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useHostProviderCliStatus } from "@/hooks/queries/system-queries";
import {
  requestComposerFocus,
  subscribeComposerFocusRequests,
} from "@/lib/composer/registry";
import { PluginComposerHostProvider } from "@/components/plugin/plugin-composer-host";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { useQuickCreateProjectController } from "@/hooks/useQuickCreateProject";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import {
  buildForkThreadRequest,
  FORK_THREAD_CREATE_SEED_LOCATION_STATE_KEY,
  type ForkThreadCreateSeed,
} from "@cloudroom/client-core";
import { recordModelPickAtom } from "@/lib/model-usage";
import { useNavigateToThreadAfterCreatePreference } from "@/lib/settings/preferences";
import {
  readInitialPromptFromSearch,
  stripInitialPromptFromSearch,
} from "./root-compose-initial-prompt";
import { isRoutePath } from "@/lib/links/routes";
import {
  getDesktopBrowserApi,
  isDesktopBrowserAvailable,
} from "@/lib/room-desktop";
import {
  useFixedPanelTabsState,
  useFixedPanelTabsStorageMaintenance,
  useRemoveFixedRightTerminalTab,
  useSetFixedRightTerminalActiveTerminal,
  useTouchFixedPanelTabsState,
  useUpdateFixedPanelTabsState,
} from "@/components/right-panel/store/panel-atoms";
import { createNewTabFixedPanelTab } from "@/components/right-panel/store/tab-model";
import type {
  HostFileTabState,
  ThreadStorageFileTabState,
  WorkspaceFileTabState,
} from "@cloudroom/client-core";
import {
  resolveUrlOpenTarget,
  useOpenLinksInAppBrowserPreference,
} from "@/lib/links/link-target";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link";
import { UrlOpenRoutingProvider } from "@/lib/links/open-url";
import {
  AppNavigationHostProvider,
  type AppFilePreviewIntent,
  type AppFixedTabOpenIntent,
  openAppFixedTabFromDestinations,
} from "@/lib/shell/navigation";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";
import { toFilePreviewLineRange } from "@/lib/links/plugin-files";
import { useNewThreadOpenTiming, useSlowRenderSpan } from "@/lib/perf";
import {
  rootComposeIntentAtom,
  useRootComposeProjectId,
} from "@/lib/composer/new-thread";
import {
  ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS,
  RootComposeSecondaryContent,
} from "./RootComposeSecondaryContent";
import { RootComposeWelcome } from "./RootComposeWelcome";
import { prefetchThreadTimeline } from "@/hooks/queries/thread-queries";
import { RootComposeMobileRecents } from "./RootComposeMobileRecents";
import type { StartingThread, StartingThreadMessage } from "./StartingThread";
import {
  shouldLoadThreadStorageFileList,
  useThreadStorageViewer,
} from "@/components/right-panel/tabs/thread-storage";
import {
  useThreadFileTabs,
  type FileSearchSelection,
} from "@/components/right-panel/store/use-panel-tabs";
import { isSecondaryFileTab } from "@/components/right-panel/store/tab-ops";
import { buildSecondaryPanelTabs } from "@/components/right-panel/shell/buildSecondaryPanelTabs";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
} from "@/components/thread/terminal/useThreadTerminalController";
import {
  buildTerminalSyncedSecondaryFileTabs,
  getRetainedTerminalTabId,
  syncTerminalTabsInFixedPanelState,
} from "@/components/right-panel/store/tab-ops";
import {
  getActiveFixedSecondaryTab,
  useSetThreadSecondaryPanelSelection,
} from "./thread-detail/threadSecondaryPanelSelection";
import {
  useThreadSecondaryPanelDrawerVisibility,
  useThreadSecondaryPanelVisibility,
} from "./thread-detail/useThreadSecondaryPanelVisibility";
import type { ThreadSecondaryPanelHostFileOpenHandler } from "./thread-detail/useThreadSecondaryPanelVisibility";
import {
  useAppCommandHandler,
  useAppCommandShortcut,
} from "@/components/commands/AppCommandProvider";
import { useOptionalPaneContext } from "./thread-detail/PaneContext";
import { useNewThreadPinCommand } from "./thread-detail/ThreadPinCommandHandler";
import { RootComposePanelCommandHandlers } from "./RootComposePanelCommandHandlers";
import type { RootComposeTerminalTarget } from "./RootComposePanelTabContent";

const ROOT_COMPOSE_FIXED_PANEL_STATE_ID = "root-compose";

const LazyRootComposePanelTabContent = lazy(() =>
  import("./RootComposePanelTabContent").then((m) => ({
    default: m.RootComposePanelTabContent,
  })),
);

const ROOT_COMPOSE_SIDEBAR_ACTION_ALIGNED_TOP_PADDING_CLASS = "pt-14";
// How long a new thread waits for its messages before it opens without them.
const STARTING_THREAD_MESSAGES_WAIT_MS = 5000;

const EMPTY_TERMINAL_SESSIONS: readonly TerminalSession[] = [];

export function readSectionIdFromLocationState(state: unknown): string | null {
  if (typeof state !== "object" || state === null) {
    return null;
  }
  if (!("sectionId" in state) || typeof state.sectionId !== "string") {
    return null;
  }
  const sectionId = state.sectionId.trim();
  return sectionId.length > 0 ? sectionId : null;
}

type RootComposeSectionTarget =
  | { kind: "clear" }
  | { sectionId: string; kind: "set" };

export function readRootComposeSectionTargetFromLocationState(
  state: unknown,
): RootComposeSectionTarget | null {
  if (typeof state !== "object" || state === null) {
    return null;
  }

  if ("sectionId" in state) {
    const sectionId = readSectionIdFromLocationState(state);
    return sectionId ? { sectionId, kind: "set" } : { kind: "clear" };
  }

  if ("focusPrompt" in state && state.focusPrompt === true) {
    return { kind: "clear" };
  }

  return null;
}

export function shouldStartComposingFromLocationState(state: unknown): boolean {
  if (typeof state !== "object" || state === null) {
    return false;
  }
  return "focusPrompt" in state && state.focusPrompt === true;
}

interface BuildMobileRecentThreadsArgs {
  sidebarNavigation: SidebarBootstrapResponse | undefined;
}

interface ShouldNavigateAfterThreadCreateArgs {
  isForkDraft: boolean;
  navigateToThreadAfterCreate: boolean;
}

interface CanCreateRootComposeTerminalArgs {
  connectedHostIds: ReadonlySet<string>;
  environmentHostId: string | null | undefined;
  terminalTarget: RootComposeTerminalTarget | null;
  environmentStatus: EnvironmentStatus | undefined;
}

interface BuildRootComposeTerminalSessionsArgs {
  environmentTerminalSessions: readonly TerminalSession[] | undefined;
  globalTerminalSessions: readonly TerminalSession[] | undefined;
  terminalTarget: RootComposeTerminalTarget | null;
}

interface RootComposeRightPanelToggleProps {
  isOpen: boolean;
  onToggle: () => void;
}

export function RootComposeRightPanelToggle({
  isOpen,
  onToggle,
}: RootComposeRightPanelToggleProps) {
  const shortcut = useAppCommandShortcut("panel.toggle");
  const rightPanelLabel = isOpen ? "Hide right panel" : "Show right panel";
  const rightPanelIconName = RIGHT_PANEL_TOGGLE_ICON_NAME;

  useEffect(() => {
    if (typeof window.requestIdleCallback === "function") {
      const idleCallback = window.requestIdleCallback(
        preloadThreadSecondaryPanel,
        { timeout: 1000 },
      );
      return () => window.cancelIdleCallback(idleCallback);
    }
    const timeout = window.setTimeout(preloadThreadSecondaryPanel, 1000);
    return () => window.clearTimeout(timeout);
  }, []);

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={`${HEADER_ICON_BUTTON_CLASS} relative`}
      aria-label={
        shortcut ? `${rightPanelLabel} (${shortcut.label})` : rightPanelLabel
      }
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
      aria-expanded={isOpen}
      onFocus={preloadThreadSecondaryPanel}
      onPointerDown={preloadThreadSecondaryPanel}
      onClick={onToggle}
    >
      <Icon name={rightPanelIconName} />
      <AppCommandShortcutHint
        shortcut={shortcut}
        className="absolute right-full mr-1"
      />
    </Button>
  );
}

function readReuseEnvironmentIdFromLocationState(
  state: unknown,
): string | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as { reuseEnvironmentId?: unknown })
    .reuseEnvironmentId;
  if (typeof candidate === "string" && candidate.length > 0) return candidate;
  return null;
}

export function shouldNavigateAfterThreadCreate({
  isForkDraft,
  navigateToThreadAfterCreate,
}: ShouldNavigateAfterThreadCreateArgs): boolean {
  return isForkDraft || navigateToThreadAfterCreate;
}

function readForkThreadCreateSeedFromLocationState(
  state: unknown,
): ForkThreadCreateSeed | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as Record<string, unknown>)[
    FORK_THREAD_CREATE_SEED_LOCATION_STATE_KEY
  ];
  if (!candidate || typeof candidate !== "object") return null;
  const value = candidate as Record<string, unknown>;
  if (
    (value.environmentId !== null &&
      (typeof value.environmentId !== "string" ||
        value.environmentId.length === 0)) ||
    typeof value.model !== "string" ||
    value.model.length === 0 ||
    typeof value.permissionMode !== "string" ||
    value.permissionMode.length === 0 ||
    typeof value.projectId !== "string" ||
    value.projectId.length === 0 ||
    typeof value.providerId !== "string" ||
    value.providerId.length === 0 ||
    typeof value.reasoningLevel !== "string" ||
    value.reasoningLevel.length === 0 ||
    typeof value.sourceThreadId !== "string" ||
    value.sourceThreadId.length === 0 ||
    typeof value.sourceThreadTitle !== "string" ||
    value.sourceThreadTitle.trim().length === 0
  ) {
    return null;
  }
  const seedPermissionMode =
    value.permissionMode === "workspace-write"
      ? "accept-edits"
      : value.permissionMode === "accept-edits" ||
          value.permissionMode === "auto" ||
          value.permissionMode === "full"
        ? value.permissionMode
        : null;
  if (seedPermissionMode === null) {
    return null;
  }
  if (
    value.serviceTier !== undefined &&
    typeof value.serviceTier !== "string"
  ) {
    return null;
  }
  if (
    value.sourceSeqEnd !== undefined &&
    (typeof value.sourceSeqEnd !== "number" ||
      !Number.isInteger(value.sourceSeqEnd) ||
      value.sourceSeqEnd < 0)
  ) {
    return null;
  }
  return {
    environmentId: value.environmentId as string | null,
    model: value.model,
    permissionMode: seedPermissionMode,
    projectId: value.projectId,
    providerId: value.providerId,
    reasoningLevel: value.reasoningLevel as ReasoningLevel,
    serviceTier: value.serviceTier as ServiceTier | undefined,
    sourceSeqEnd: value.sourceSeqEnd as number | undefined,
    sourceThreadId: value.sourceThreadId,
    sourceThreadTitle: value.sourceThreadTitle.trim(),
  };
}

function readExecutionTargetFromLocationState(
  state: unknown,
): "local" | "cloud" | null {
  const target = (state as { executionTarget?: unknown } | null)
    ?.executionTarget;
  return target === "local" || target === "cloud" ? target : null;
}

export function hasSingleUseRootComposeTargetState(state: unknown): boolean {
  return (
    readRootComposeSectionTargetFromLocationState(state) !== null ||
    readReuseEnvironmentIdFromLocationState(state) !== null ||
    readForkThreadCreateSeedFromLocationState(state) !== null ||
    readExecutionTargetFromLocationState(state) !== null
  );
}

export function readInitialPromptFromLocationState(
  state: unknown,
): string | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as { initialPrompt?: unknown }).initialPrompt;
  if (typeof candidate === "string" && candidate.length > 0) return candidate;
  return null;
}

export function shouldReplaceInitialPromptFromLocationState(
  state: unknown,
): boolean {
  return (
    state !== null &&
    typeof state === "object" &&
    "replaceInitialPrompt" in state &&
    state.replaceInitialPrompt === true
  );
}

export function buildMobileRecentThreads({
  sidebarNavigation,
}: BuildMobileRecentThreadsArgs): ThreadListEntry[] {
  if (!sidebarNavigation) return [];

  const threads: ThreadListEntry[] = [
    ...sidebarNavigation.personalProject.threads,
  ];
  for (const project of sidebarNavigation.projects) {
    threads.push(...project.threads);
  }
  return threads;
}

export function canCreateRootComposeTerminal({
  connectedHostIds,
  environmentHostId,
  terminalTarget,
  environmentStatus,
}: CanCreateRootComposeTerminalArgs): boolean {
  if (terminalTarget === null) {
    return false;
  }
  if (terminalTarget.kind === "environment") {
    return (
      environmentStatus === "ready" &&
      environmentHostId !== null &&
      environmentHostId !== undefined &&
      connectedHostIds.has(environmentHostId)
    );
  }
  return connectedHostIds.has(terminalTarget.hostId);
}

export function buildRootComposeTerminalSessions({
  environmentTerminalSessions,
  globalTerminalSessions,
  terminalTarget,
}: BuildRootComposeTerminalSessionsArgs):
  | readonly TerminalSession[]
  | undefined {
  if (terminalTarget?.kind === "environment") {
    return environmentTerminalSessions;
  }
  if (terminalTarget?.kind === "host_path") {
    return globalTerminalSessions?.filter(
      (session) =>
        session.threadId === null &&
        session.environmentId === null &&
        session.hostId === terminalTarget.hostId &&
        (terminalTarget.cwd === null ||
          session.initialCwd === terminalTarget.cwd),
    );
  }
  return undefined;
}

function ProjectsLoadError() {
  const { refetch, isFetching } = useSidebarNavigation();
  return (
    <PageShell contentClassName="min-h-full items-center justify-center">
      <div className="flex flex-col items-center gap-3 py-12">
        <p className="text-center text-sm text-destructive">
          Failed to load projects.
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          Retry
        </Button>
      </div>
    </PageShell>
  );
}

export function RootComposeView() {
  useSlowRenderSpan("compose");
  const { isHidden = false, isSplitPane = false } =
    useOptionalPaneContext() ?? {};
  useNewThreadOpenTiming(!isHidden);
  const [rootComposeProjectId, setRootComposeProjectId] =
    useRootComposeProjectId();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const createThread = useCreateThread();
  const jotaiStore = useStore();
  const pinIfRequested = useNewThreadPinCommand(createThread.isPending);
  const [rootComposeSectionId, setRootComposeSectionId] = useState<
    string | null
  >(() => (isHidden ? null : readSectionIdFromLocationState(location.state)));
  const [lastCreatedThreadId, setLastCreatedThreadId] = useState<string | null>(
    null,
  );
  const [startedComposing, setStartedComposing] = useState(
    () => !isHidden && shouldStartComposingFromLocationState(location.state),
  );
  const [navigateToThreadAfterCreate] =
    useNavigateToThreadAfterCreatePreference();
  // Loaded before Send: React holds back a screen that loads late for 300 ms.
  const [StartingScreen, setStartingScreen] = useState<
    typeof StartingThread | null
  >(null);
  useEffect(() => {
    import("./StartingThread").then(
      (m) => setStartingScreen(() => m.StartingThread),
      () => {},
    );
  }, []);
  // The starting screen belongs to the visit that sent the message. Going
  // anywhere else, even "New thread" at this same address, puts it away.
  const [startingThread, setStartingThread] = useState<
    (StartingThreadMessage & { visit: string }) | null
  >(null);
  if (startingThread && (isHidden || startingThread.visit !== location.key)) {
    setStartingThread(null);
  }
  const [forkSeed, setForkSeed] = useState<ForkThreadCreateSeed | null>(() =>
    isHidden ? null : readForkThreadCreateSeedFromLocationState(location.state),
  );
  // Set by a link that needs one machine, whatever the project last used.
  const [startOn, setStartOn] = useState<"local" | "cloud" | null>(() =>
    isHidden ? null : readExecutionTargetFromLocationState(location.state),
  );
  const [prevIsHidden, setPrevIsHidden] = useState(isHidden);
  if (prevIsHidden !== isHidden) {
    setPrevIsHidden(isHidden);
    if (isHidden) {
      setRootComposeSectionId(null);
      setForkSeed(null);
      setStartOn(null);
    }
  }

  const handleProjectChange = useCallback(
    (projectId: string) => {
      setForkSeed(null);
      setRootComposeProjectId(projectId);
    },
    [setRootComposeProjectId],
  );
  const handleSubmit = useCallback(
    async (request: NewThreadComposerSubmission) => {
      const shouldNavigateToCreatedThread = shouldNavigateAfterThreadCreate({
        isForkDraft: forkSeed !== null,
        navigateToThreadAfterCreate,
      });
      const { sendAt, modelDefaultReasoning, ...fields } = request;
      const requestFields = modelDefaultReasoning
        ? { ...fields, reasoningLevel: undefined }
        : fields;
      // The Pinned header's "New thread" pins the thread instead of filing it in a section.
      const pinNewThread = rootComposeSectionId === "pinned";
      // Send pressed during the first agent's count-off: an untouched prompt still starts the first agent.
      const firstText =
        request.input.length === 1 && request.input[0]?.type === "text"
          ? request.input[0].text
          : "";
      const firstAgent =
        forkSeed === null && sendAt === undefined
          ? claimFirstAgentSubmit(jotaiStore, firstText)
          : null;
      const createRequest = firstAgent
        ? firstAgent.request
        : forkSeed === null
          ? {
              ...requestFields,
              ...(rootComposeSectionId && !pinNewThread
                ? { sectionId: rootComposeSectionId }
                : {}),
              ...(pinNewThread ? { pinned: true } : {}),
            }
          : buildForkThreadRequest({
              ...forkSeed,
              environment: request.environment,
              executionTarget: request.executionTarget,
              requestId: request.requestId,
              input: request.input,
              model: request.model,
              permissionMode: request.permissionMode,
              pluginSubmission: request.pluginSubmission,
              providerId: request.providerId,
              reasoningLevel: request.reasoningLevel,
              serviceTier: request.serviceTier,
            });
      // The message shows in a thread at once, instead of a spinner on Send. Split panes wait as before, and so do
      // forks, scheduled sends, and plugin sends, which open on something else.
      const showsStartingThread =
        shouldNavigateToCreatedThread &&
        !isSplitPane &&
        forkSeed === null &&
        sendAt === undefined &&
        request.pluginSubmission === undefined;
      const visit = location.key;
      // Read from the browser: this screen may be hidden or gone by the time it asks.
      const leftStartingThread = () =>
        showsStartingThread &&
        (window.history.state?.key ?? "default") !== visit;
      if (showsStartingThread) {
        setStartingThread({
          input: request.input,
          projectId: request.projectId,
          sentAt: Date.now(),
          visit,
        });
      }
      try {
        const thread = await createThread.mutateAsync(
          sendAt === undefined
            ? createRequest
            : {
                ...createRequest,
                ...(sendAt === undefined ? {} : { sendAt }),
              },
        );
        if (firstAgent) {
          reportFirstAgentStep("done", firstAgent.inCloud ? "cloud" : "local");
        } else if (forkSeed === null && request.model) {
          // Only threads started by hand count toward the model picker's order.
          jotaiStore.set(recordModelPickAtom, request.providerId, request.model);
        }
        await pinIfRequested(thread.id, pinNewThread, thread.pinnedAt !== null);
        setLastCreatedThreadId(thread.id);
        // The thread opens with its messages loaded, so the message never blinks out. Leaving ends the wait, because
        // it holds back the next Send.
        if (showsStartingThread) {
          let loaded = false;
          void prefetchThreadTimeline(queryClient, thread.id).then(() => {
            loaded = true;
          });
          const end = Date.now() + STARTING_THREAD_MESSAGES_WAIT_MS;
          while (!loaded && !leftStartingThread() && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        // Whoever left the starting screen stays where they went, with what they began there; the thread is in Recent.
        if (leftStartingThread()) return;
        setForkSeed(null);
        setRootComposeSectionId(null);
        if (shouldNavigateToCreatedThread) {
          navigate(
            getThreadRoutePath({
              projectId: thread.projectId,
              threadId: thread.id,
            }),
          );
        }
      } catch (error) {
        // The composer comes back, with the prompt still in it. A thread that
        // was made keeps this screen up until its own replaces it.
        setStartingThread(null);
        if (firstAgent) reportFirstAgentStep("skipped", "failed");
        throw error;
      }
    },
    [
      createThread,
      forkSeed,
      isSplitPane,
      jotaiStore,
      location.key,
      queryClient,
      navigate,
      navigateToThreadAfterCreate,
      pinIfRequested,
      rootComposeSectionId,
    ],
  );
  const composerSeed = useMemo(
    () =>
      forkSeed === null
        ? startOn
          ? { executionTarget: startOn }
          : undefined
        : {
            providerId: forkSeed.providerId,
            model: forkSeed.model,
            reasoningLevel: forkSeed.reasoningLevel,
            serviceTier: forkSeed.serviceTier,
            permissionMode: forkSeed.permissionMode,
            // A Cloud thread forks into a new cloud sandbox.
            ...(forkSeed.environmentId === null
              ? { executionTarget: "cloud" as const }
              : {
                  environment: {
                    type: "reuse" as const,
                    environmentId: forkSeed.environmentId,
                  },
                }),
          },
    [forkSeed, startOn],
  );

  return (
    <NewThreadComposer
      projectId={rootComposeProjectId}
      onProjectChange={handleProjectChange}
      draftStorage={{ kind: "new-thread" }}
      selectionScope="new-thread"
      seed={composerSeed}
      resetKey={forkSeed?.sourceThreadId ?? null}
      preferReadyProviderWhenUnset={forkSeed === null}
      onSubmit={handleSubmit}
    >
      {(composer) =>
        StartingScreen && startingThread ? (
          <StartingScreen
            input={startingThread.input}
            projectId={startingThread.projectId}
            sentAt={startingThread.sentAt}
          />
        ) : (
          <RootComposeSurface
            composer={composer}
            forkSeed={forkSeed}
            lastCreatedThreadId={lastCreatedThreadId}
            rootComposeProjectId={rootComposeProjectId}
            setForkSeed={setForkSeed}
            setRootComposeProjectId={setRootComposeProjectId}
            setRootComposeSectionId={setRootComposeSectionId}
            setStartOn={setStartOn}
            setStartedComposing={setStartedComposing}
            startedComposing={startedComposing}
          />
        )
      }
    </NewThreadComposer>
  );
}

interface RootComposeSurfaceProps {
  composer: NewThreadComposerState;
  forkSeed: ForkThreadCreateSeed | null;
  lastCreatedThreadId: string | null;
  rootComposeProjectId: string;
  setForkSeed: (seed: ForkThreadCreateSeed | null) => void;
  setRootComposeProjectId: (projectId: string) => void;
  setRootComposeSectionId: (sectionId: string | null) => void;
  setStartOn: (target: "local" | "cloud" | null) => void;
  setStartedComposing: (started: boolean) => void;
  startedComposing: boolean;
}

function RootComposeSurface({
  composer,
  forkSeed,
  lastCreatedThreadId,
  rootComposeProjectId,
  setForkSeed,
  setRootComposeProjectId,
  setRootComposeSectionId,
  setStartOn,
  setStartedComposing,
  startedComposing,
}: RootComposeSurfaceProps) {
  const paneContext = useOptionalPaneContext();
  const isFocusedPane = paneContext?.isFocused ?? true;
  const isHidden = paneContext?.isHidden ?? false;
  const location = useLocation();
  const navigate = useNavigate();
  const isPointerCoarse = usePointerCoarse();
  const quickCreateProject = useQuickCreateProjectController();
  const [projectPickerOpened, setProjectPickerOpened] = useState(false);
  const handleProjectPickerOpen = useCallback(
    () => setProjectPickerOpened(true),
    [],
  );
  const projectSuggestions = useProjectSuggestions(
    !isHidden && projectPickerOpened,
  );
  const [rootComposeIntent, setRootComposeIntent] = useAtom(
    rootComposeIntentAtom,
  );
  const {
    projectId,
    isProjectless,
    projects,
    sidebarNavigation,
    sidebarNavigationError,
    currentProject,
    projectSources,
    connectedHostIds,
    primaryHostId,
    parsedEnvironment,
    projectHostId: rootProjectHostId,
    panelThreadId: rootPanelThreadId,
    selectedProviderId,
    promptDraft,
    focusPromptBox,
    pluginComposerHost: sharedPluginComposerHost,
    textEffects: promptTextEffects,
    isSubmitting,
    seedEnvironmentSelectionValue,
    setEnvironmentSelectionValue,
    setProviderModelReasoning,
    setPermissionMode,
    renderPromptBox,
    connectionFooter,
  } = composer;
  const rootPanelEnvironmentId =
    parsedEnvironment?.type === "reuse"
      ? parsedEnvironment.environmentId
      : null;
  const pluginComposerHost = useMemo(
    () => ({
      ...sharedPluginComposerHost,
      focus: () => requestComposerFocus(promptDraft.storageKey),
    }),
    [promptDraft.storageKey, sharedPluginComposerHost],
  );

  useEffect(() => {
    if (projectId === rootComposeProjectId) return;
    setRootComposeProjectId(projectId);
  }, [projectId, rootComposeProjectId, setRootComposeProjectId]);
  useEffect(
    () =>
      subscribeComposerFocusRequests(promptDraft.storageKey, () => {
        setStartedComposing(true);
        window.requestAnimationFrame(focusPromptBox);
      }),
    [focusPromptBox, promptDraft.storageKey, setStartedComposing],
  );
  const handleRootPanelSelectionAddToChat = useCallback(
    (text: string, attachments?: readonly PromptDraftAttachment[]) => {
      promptDraft.addQuote(text, attachments);
      setStartedComposing(true);
      window.requestAnimationFrame(focusPromptBox);
    },
    [focusPromptBox, promptDraft, setStartedComposing],
  );

  const setPromptDraft = promptDraft.setDraft;
  const restorePromptDraftIfEmpty = promptDraft.restoreIfEmpty;

  useEffect(() => {
    if (isHidden || !isFocusedPane || rootComposeIntent === null) return;
    setRootComposeSectionId(rootComposeIntent.sectionId);
    setForkSeed(null);
    setStartOn(null);
    if (rootComposeIntent.focusPrompt) {
      setStartedComposing(true);
      if (!isPointerCoarse) focusPromptBox();
    }
    setRootComposeIntent(null);
  }, [
    focusPromptBox,
    isFocusedPane,
    isHidden,
    isPointerCoarse,
    rootComposeIntent,
    setForkSeed,
    setRootComposeIntent,
    setRootComposeSectionId,
    setStartOn,
    setStartedComposing,
  ]);
  useEffect(() => {
    if (isHidden) return;
    const initialPrompt = readInitialPromptFromSearch(location.search);
    if (initialPrompt === null) return;
    setStartedComposing(true);
    setPromptDraft({ text: initialPrompt, mentions: [], attachments: [] });
    navigate(
      getRootComposeRoutePath() + stripInitialPromptFromSearch(location.search),
      { replace: true, state: location.state },
    );
  }, [
    isHidden,
    location.search,
    location.state,
    navigate,
    setPromptDraft,
    setStartedComposing,
  ]);
  useEffect(() => {
    if (isHidden) return;
    const sectionTarget = readRootComposeSectionTargetFromLocationState(
      location.state,
    );
    const reuseEnvironmentId = readReuseEnvironmentIdFromLocationState(
      location.state,
    );
    const nextForkSeed = readForkThreadCreateSeedFromLocationState(
      location.state,
    );
    const nextStartOn = readExecutionTargetFromLocationState(location.state);
    if (!hasSingleUseRootComposeTargetState(location.state)) return;
    if (shouldStartComposingFromLocationState(location.state)) {
      setStartedComposing(true);
    }
    if (sectionTarget?.kind === "set") {
      setRootComposeSectionId(sectionTarget.sectionId);
    } else if (sectionTarget?.kind === "clear") {
      setRootComposeSectionId(null);
    }
    setStartOn(nextStartOn);
    // Counts as a pick, so an older send that finishes later leaves it alone.
    if (nextStartOn ?? nextForkSeed) seedEnvironmentSelectionValue(null);
    if (reuseEnvironmentId !== null) {
      seedEnvironmentSelectionValue(encodeReuseValue(reuseEnvironmentId));
    }
    if (nextForkSeed !== null) {
      setForkSeed(nextForkSeed);
      setRootComposeProjectId(nextForkSeed.projectId);
      setProviderModelReasoning(nextForkSeed);
      setPermissionMode(nextForkSeed.permissionMode);
      // A Local fork gets its own worktree with the source's code, so the two threads never edit the same files.
      // A Cloud fork has no folder; its seed selects Cloud instead.
      if (nextForkSeed.environmentId !== null) {
        seedEnvironmentSelectionValue(
          encodeProviderValue(GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID),
        );
      }
    }
    navigate(getRootComposeRoutePath() + location.search, {
      replace: true,
      state: null,
    });
  }, [
    isHidden,
    location.search,
    location.state,
    navigate,
    seedEnvironmentSelectionValue,
    setForkSeed,
    setPermissionMode,
    setProviderModelReasoning,
    setRootComposeProjectId,
    setRootComposeSectionId,
    setStartOn,
    setStartedComposing,
  ]);
  useEffect(() => {
    if (isHidden) return;
    const initialPrompt = readInitialPromptFromLocationState(location.state);
    if (initialPrompt === null) return;
    const nextDraft = { text: initialPrompt, mentions: [], attachments: [] };
    if (shouldReplaceInitialPromptFromLocationState(location.state)) {
      setPromptDraft(nextDraft);
    } else {
      restorePromptDraftIfEmpty(nextDraft);
    }
    // Carry a section or machine target along, or the next pass reads focusPrompt alone as a clear.
    const state = location.state as {
      executionTarget?: unknown;
      sectionId?: unknown;
    };
    navigate(getRootComposeRoutePath() + location.search, {
      replace: true,
      state: {
        focusPrompt: true,
        ...("sectionId" in state ? { sectionId: state.sectionId } : {}),
        ...("executionTarget" in state
          ? { executionTarget: state.executionTarget }
          : {}),
      },
    });
  }, [
    isHidden,
    location.search,
    location.state,
    navigate,
    restorePromptDraftIfEmpty,
    setPromptDraft,
  ]);
  const shouldFocusPrompt =
    typeof location.state === "object" &&
    location.state !== null &&
    "focusPrompt" in location.state &&
    location.state.focusPrompt === true;
  useEffect(() => {
    if (isHidden || !shouldFocusPrompt || isPointerCoarse) return;
    const handle = window.requestAnimationFrame(focusPromptBox);
    return () => window.cancelAnimationFrame(handle);
  }, [focusPromptBox, isHidden, isPointerCoarse, location.key, shouldFocusPrompt]);

  const isCompactViewport = useIsCompactViewport();
  const mobileRecentThreads = useMemo(
    () =>
      isCompactViewport ? buildMobileRecentThreads({ sidebarNavigation }) : [],
    [isCompactViewport, sidebarNavigation],
  );
  const systemProviders = useSystemProviders().data;
  const mobileRecentProvidersById = useMemo(() => {
    const byId = new Map<string, ProviderInfo>();
    if (!isCompactViewport) return byId;
    for (const provider of systemProviders ?? []) {
      byId.set(provider.id, provider);
    }
    return byId;
  }, [isCompactViewport, systemProviders]);
  const mobileRecentProjectNamesById = useMemo(() => {
    const namesById = new Map<string, string>();
    if (!isCompactViewport || !sidebarNavigation) return namesById;
    namesById.set(
      sidebarNavigation.personalProject.id,
      sidebarNavigation.personalProject.name,
    );
    for (const project of sidebarNavigation.projects) {
      namesById.set(project.id, project.name);
    }
    return namesById;
  }, [isCompactViewport, sidebarNavigation]);

  const providerCliStatus = useHostProviderCliStatus({
    hostId: rootProjectHostId,
    enabled: !isHidden && rootProjectHostId !== null,
  });
  const { busyJobKeys, startInstall } = useProviderCliInstallRunner();
  const selectedProviderCliStatus =
    providerCliStatus.data?.[selectedProviderId] ?? null;
  const isProviderCliVersionBlocked =
    selectedProviderCliStatus?.versionUnsupported === true;
  const selectedProviderCliIssue = useMemo(() => {
    if (!isProviderCliVersionBlocked || selectedProviderCliStatus === null) {
      return null;
    }
    const issue = buildProviderCliIssue({
      provider: selectedProviderId,
      status: selectedProviderCliStatus,
    });
    return issue && hasProviderCliAction(issue) ? issue : null;
  }, [
    isProviderCliVersionBlocked,
    selectedProviderCliStatus,
    selectedProviderId,
  ]);

  const selectedProvider = useMemo(
    () =>
      systemProviders?.find((provider) => provider.id === selectedProviderId),
    [selectedProviderId, systemProviders],
  );
  const selectedProviderDisplayName =
    selectedProvider?.displayName ??
    selectedProviderCliStatus?.displayName ??
    selectedProviderId;

  const handleSelectStarterPrompt = useCallback(
    (promptText: string) => {
      setPromptDraft({ text: promptText, mentions: [], attachments: [] });
      setStartedComposing(true);
      window.requestAnimationFrame(focusPromptBox);
    },
    [focusPromptBox, setPromptDraft, setStartedComposing],
  );
  const handleUpdateProviderCli = useCallback(() => {
    if (selectedProviderCliIssue === null || rootProjectHostId === null) return;
    startInstall({
      hostId: rootProjectHostId,
      issue: selectedProviderCliIssue,
    });
  }, [selectedProviderCliIssue, rootProjectHostId, startInstall]);
  useEffect(() => {
    if (selectedProviderCliIssue === null || rootProjectHostId === null) return;
    autoStartProviderCliInstall({
      hostId: rootProjectHostId,
      issue: selectedProviderCliIssue,
    });
  }, [selectedProviderCliIssue, rootProjectHostId]);

  useFixedPanelTabsStorageMaintenance();
  const fixedPanelTabsState = useFixedPanelTabsState(
    ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    null,
  );
  const isPersistedSecondaryPanelOpen = fixedPanelTabsState.secondary.isOpen;
  const activeFixedSecondaryTab = getActiveFixedSecondaryTab({
    fixedPanelTabsState,
  });
  const retainedTerminalId = useMemo(
    () =>
      getRetainedTerminalTabId({
        activeTab: activeFixedSecondaryTab,
        isPanelOpen: isPersistedSecondaryPanelOpen,
      }),
    [activeFixedSecondaryTab, isPersistedSecondaryPanelOpen],
  );
  const activeFixedSecondaryTabId = activeFixedSecondaryTab?.id ?? null;
  const secondaryPanelDrawerVisibility =
    useThreadSecondaryPanelDrawerVisibility({
      isCompactViewport,
      threadId: ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    });
  const isSecondaryPanelOpen = isCompactViewport
    ? secondaryPanelDrawerVisibility.isDrawerVisible
    : isPersistedSecondaryPanelOpen;
  const touchFixedPanelTabsState = useTouchFixedPanelTabsState(
    ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    null,
  );
  const updateFixedPanelTabsState = useUpdateFixedPanelTabsState(
    ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    null,
  );
  const setActiveFixedTerminal = useSetFixedRightTerminalActiveTerminal(
    ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    null,
  );
  const [shouldAutoFocusTerminal, setShouldAutoFocusTerminal] = useState(false);
  const handleTerminalAutoFocusHandled = useCallback(
    () => setShouldAutoFocusTerminal(false),
    [],
  );
  const removeFixedTerminalTab = useRemoveFixedRightTerminalTab(
    ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    null,
    secondaryPanelDrawerVisibility.closeDrawer,
  );
  const setRootSecondaryPanel = useSetThreadSecondaryPanelSelection(
    ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    null,
  );
  const rootPanelEnvironmentQuery = useEnvironment(rootPanelEnvironmentId, {
    enabled: !isHidden && rootPanelEnvironmentId !== null,
    staleTime: 5_000,
  });
  const rootPanelEnvironment = rootPanelEnvironmentQuery.data;
  const rootPanelHostPathTerminalTarget =
    useMemo<RootComposeTerminalTarget | null>(() => {
      if (rootPanelEnvironmentId !== null) {
        return null;
      }
      const selectedHostId = rootProjectHostId;
      if (selectedHostId === null) {
        return null;
      }
      const source =
        findLocalPathProjectSourceForHost(projectSources, selectedHostId) ??
        projectSources.find((projectSource) => projectSource.isDefault) ??
        null;
      if (!source) {
        return {
          kind: "host_path",
          hostId: selectedHostId,
          cwd: null,
        };
      }
      return {
        kind: "host_path",
        hostId: source.hostId,
        cwd: source.path,
      };
    }, [projectSources, rootPanelEnvironmentId, rootProjectHostId]);
  const rootPanelTerminalTarget = useMemo<RootComposeTerminalTarget | null>(
    () =>
      rootPanelEnvironmentId !== null
        ? { kind: "environment", environmentId: rootPanelEnvironmentId }
        : rootPanelHostPathTerminalTarget,
    [rootPanelEnvironmentId, rootPanelHostPathTerminalTarget],
  );
  const {
    checkThreadStorageFileExists: checkRootThreadStorageFileExists,
    threadStorageFiles: rootThreadStorageFiles,
  } = useThreadStorageViewer({
    fileListEnabled:
      !isHidden &&
      shouldLoadThreadStorageFileList({
        hasThread: rootPanelThreadId !== null,
        isSecondaryPanelOpen,
        secondaryTabs: fixedPanelTabsState.secondary.tabs,
      }),
    threadId: rootPanelThreadId ?? undefined,
  });
  const environmentTerminalsListQuery = useEnvironmentTerminals(
    rootPanelEnvironmentId ?? "",
    {
      enabled:
        !isHidden &&
        isSecondaryPanelOpen &&
        rootPanelTerminalTarget?.kind === "environment",
    },
  );
  const globalTerminalsListQuery = useTerminals(
    rootPanelTerminalTarget?.kind === "host_path"
      ? {
          kind: "host_path",
          hostId: rootPanelTerminalTarget.hostId,
          ...(rootPanelTerminalTarget.cwd === null
            ? {}
            : { cwd: rootPanelTerminalTarget.cwd }),
        }
      : null,
    {
      enabled:
        !isHidden &&
        isSecondaryPanelOpen &&
        rootPanelTerminalTarget?.kind === "host_path",
    },
  );
  const loadedTerminalSessions = useMemo(
    () =>
      buildRootComposeTerminalSessions({
        environmentTerminalSessions:
          environmentTerminalsListQuery.data?.sessions,
        globalTerminalSessions: globalTerminalsListQuery.data?.sessions,
        terminalTarget: rootPanelTerminalTarget,
      }),
    [
      environmentTerminalsListQuery.data?.sessions,
      globalTerminalsListQuery.data?.sessions,
      rootPanelTerminalTarget,
    ],
  );
  const terminalSessions = loadedTerminalSessions ?? EMPTY_TERMINAL_SESSIONS;
  const terminalsListLoaded = loadedTerminalSessions !== undefined;
  const terminalsById = useMemo(
    () => new Map(terminalSessions.map((session) => [session.id, session])),
    [terminalSessions],
  );
  const [shouldAutoFocusNewTab, setShouldAutoFocusNewTab] = useState(false);
  const handleNewTabAutoFocusHandled = useCallback(
    () => setShouldAutoFocusNewTab(false),
    [],
  );
  const [browserAddressFocusRequest, setBrowserAddressFocusRequest] =
    useState<BrowserAddressFocusRequest | null>(null);
  const { newThreadPanelActions: rootPanelNewThreadPanelActions } =
    usePluginSlots();
  const {
    browserTabs,
    activateTab,
    closeTab,
    openPluginPanel,
    openTab,
    orderedSecondaryFileTabs,
    reopenClosedTab,
    reorderTab,
    selectFileSearchResult,
    updateBrowserTab,
  } = useThreadFileTabs({
    panelStateId: ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
    syncThreadId: null,
    environmentId: rootPanelEnvironmentId,
    fileOwnerThreadId: rootPanelThreadId,
    onCloseLastTab: secondaryPanelDrawerVisibility.closeDrawer,
    preserveWorkspaceTabsAcrossContexts: true,
    projectHostId: rootProjectHostId,
    projectId: isProjectless ? null : projectId,
    retainedTerminalId,
    storageFileExists: checkRootThreadStorageFileExists,
    storageFiles: rootThreadStorageFiles,
    terminalSessions: loadedTerminalSessions,
  });
  const rootPluginPanelActions = usePluginNewThreadPanelActions({
    openPluginPanel,
    projectId: isProjectless ? null : projectId,
  });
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
    if (!terminalsListLoaded) {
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
    terminalsListLoaded,
    updateFixedPanelTabsState,
  ]);
  const canCreateRootTerminal = canCreateRootComposeTerminal({
    connectedHostIds,
    environmentHostId: rootPanelEnvironment?.hostId,
    terminalTarget: rootPanelTerminalTarget,
    environmentStatus: rootPanelEnvironment?.status,
  });
  const openPersistedWorkspaceFile = useCallback(
    (
      file: WorkspaceFileTabState,
      options?: { viewer?: FileOpenerOverride },
    ) => {
      openTab({ kind: "workspace-file-preview", tab: file }, options);
    },
    [openTab],
  );
  const openPersistedStorageFile = useCallback(
    (
      file: ThreadStorageFileTabState,
      options?: { viewer?: FileOpenerOverride },
    ) => {
      openTab({ kind: "thread-storage-file-preview", tab: file }, options);
    },
    [openTab],
  );
  const openPersistedHostFile =
    useCallback<ThreadSecondaryPanelHostFileOpenHandler>(
      (file: HostFileTabState, options) => {
        openTab({ kind: "host-file-preview", tab: file }, options);
      },
      [openTab],
    );
  const closeRootSecondaryPanel = useCallback(() => {
    setRootSecondaryPanel(null);
  }, [setRootSecondaryPanel]);
  const toggleRootPersistedSecondaryPanel = useCallback(() => {
    if (isPersistedSecondaryPanelOpen) {
      closeRootSecondaryPanel();
      return;
    }
    openTab({ kind: "new-tab" });
  }, [closeRootSecondaryPanel, isPersistedSecondaryPanelOpen, openTab]);
  const {
    closePanel: closeSecondaryPanel,
    openCompactDrawer,
    openHostFile,
    openStorageFile,
    openWorkspaceFile,
  } = useThreadSecondaryPanelVisibility({
    closePersistedPanel: closeRootSecondaryPanel,
    drawerVisibility: secondaryPanelDrawerVisibility,
    isCompactViewport,
    isPersistedOpen: isPersistedSecondaryPanelOpen,
    openPersistedCommitDiff: () => undefined,
    openPersistedDiffFile: () => undefined,
    openPersistedDiffPanel: () => undefined,
    openPersistedHostFile,
    openPersistedPanel: setRootSecondaryPanel,
    openPersistedStorageFile,
    openPersistedWorkspaceFile,
    togglePersistedPanel: toggleRootPersistedSecondaryPanel,
  });
  const handleOpenLiveFilePreview = useCallback(
    (intent: AppFilePreviewIntent): boolean => {
      const normalized = normalizeExperimentalFileOpenOptions(intent);
      if (normalized === null) return false;
      const lineRange = toFilePreviewLineRange(normalized.location);
      const options =
        intent.viewer === undefined ? undefined : { viewer: intent.viewer };
      switch (normalized.target.kind) {
        case "workspace":
          if (normalized.target.environmentId !== rootPanelEnvironmentId) {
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
          if (
            rootPanelThreadId === null ||
            normalized.target.hostId !== rootPanelEnvironment?.hostId
          ) {
            return false;
          }
          openHostFile({ lineRange, path: normalized.target.path }, options);
          return true;
        case "thread-storage":
          if (normalized.target.threadId !== rootPanelThreadId) return false;
          openStorageFile({ lineRange, path: normalized.target.path }, options);
          return true;
      }
    },
    [
      openHostFile,
      openStorageFile,
      openWorkspaceFile,
      rootPanelEnvironment?.hostId,
      rootPanelEnvironmentId,
      rootPanelThreadId,
    ],
  );
  const appNavigationCapabilities = useMemo(
    () => ({
      openFilePreview: handleOpenLiveFilePreview,
      openFixedTab: (intent: AppFixedTabOpenIntent) =>
        openAppFixedTabFromDestinations([], intent),
    }),
    [handleOpenLiveFilePreview],
  );
  const resolveMentionLink = useCallback<PromptMentionLinkResolver>(
    (resource) => {
      if (resource.kind === "thread") {
        return () =>
          navigate(
            getThreadRoutePath({
              projectId: resource.projectId ?? projectId,
              threadId: resource.threadId,
            }),
          );
      }
      if (resource.kind === "project") {
        return () => navigate(getProjectComposeRoutePath(resource.projectId));
      }
      if (resource.kind !== "path" || resource.entryKind !== "file") {
        return null;
      }
      if (resource.source === "thread-storage") {
        if (rootPanelThreadId === null) {
          return null;
        }
        return () => {
          handleOpenLiveFilePreview({
            target: {
              kind: "thread-storage",
              threadId: rootPanelThreadId,
              path: resource.path,
            },
            location: null,
          });
        };
      }
      if (isProjectless) {
        return null;
      }
      if (rootPanelEnvironmentId === null) return null;
      return () => {
        handleOpenLiveFilePreview({
          target: {
            kind: "workspace",
            environmentId: rootPanelEnvironmentId,
            path: resource.path,
          },
          location: null,
        });
      };
    },
    [
      isProjectless,
      handleOpenLiveFilePreview,
      navigate,
      projectId,
      rootPanelEnvironmentId,
      rootPanelThreadId,
    ],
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
  const openBrowserTabAndReveal = useCallback(
    (url?: string) => {
      openBrowserTab(url);
      openCompactDrawer();
    },
    [openBrowserTab, openCompactDrawer],
  );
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
  const browserTabIds = useMemo(
    () => new Set(browserTabs.map((tab) => tab.id)),
    [browserTabs],
  );
  useEffect(() => {
    const browserApi = getDesktopBrowserApi();
    if (browserApi === null) {
      return;
    }
    if (browserApi.onScopedOpenTab) {
      return browserApi.onScopedOpenTab(({ tabId, url }) => {
        if (browserTabIds.has(tabId)) {
          openBrowserTabAndReveal(url);
        }
      });
    }
    return browserApi.onOpenTab(({ url }) => {
      if (isRoutePath({ path: url })) {
        return;
      }
      openBrowserTabAndReveal(url);
    });
  }, [browserTabIds, openBrowserTabAndReveal]);
  const renderBrowserDeck = useCallback(
    ({
      activeBrowserTabId,
      canHandleBrowserCommands,
      canShowNativeBrowserView,
      onNativeFocus,
    }: {
      activeBrowserTabId: string | null;
      canHandleBrowserCommands: boolean;
      canShowNativeBrowserView: boolean;
      onNativeFocus: () => void;
    }) => {
      // Composer tabs survive environment changes. Keep their native owner and original environment stable.
      const activeTab = browserTabs.find(
        (tab) => tab.id === activeBrowserTabId,
      );
      if (!activeTab) return null;
      return (
        <LazyBrowserTabDeck
          browserTabs={browserTabs}
          activeBrowserTabId={activeBrowserTabId}
          addressFocusRequest={browserAddressFocusRequest}
          onAddressFocusRequestConsumed={
            handleBrowserAddressFocusRequestConsumed
          }
          environmentId={activeTab.environmentId}
          canShowNativeBrowserView={canShowNativeBrowserView}
          canHandleBrowserCommands={canHandleBrowserCommands}
          onNativeFocus={onNativeFocus}
          threadId={ROOT_COMPOSE_FIXED_PANEL_STATE_ID}
          onUpdate={updateBrowserTab}
        />
      );
    },
    [
      browserAddressFocusRequest,
      browserTabs,
      handleBrowserAddressFocusRequestConsumed,
      updateBrowserTab,
    ],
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
  const handleOpenNewTab = useCallback(() => {
    openTab({ kind: "new-tab" });
    openCompactDrawer();
    setShouldAutoFocusNewTab(true);
  }, [openCompactDrawer, openTab]);
  useAppCommandHandler("panel.newTab", () => {
    if (!isFocusedPane) return false;
    handleOpenNewTab();
    return true;
  });
  useAppCommandHandler("panel.reopenClosedTab", () => {
    if (!isFocusedPane || !reopenClosedTab()) return false;
    openCompactDrawer();
    return true;
  });
  useAppCommandHandler("file.quickOpen", () => {
    if (!isFocusedPane) return false;
    handleOpenNewTab();
    return true;
  });
  const handleToggleSecondaryPanel = useCallback(() => {
    if (isSecondaryPanelOpen) {
      closeSecondaryPanel();
      return;
    }
    handleOpenNewTab();
  }, [closeSecondaryPanel, handleOpenNewTab, isSecondaryPanelOpen]);
  const createEnvironmentTerminalMutation = useCreateEnvironmentTerminal();
  const createHostPathTerminalMutation = useCreateTerminal();
  const closeEnvironmentTerminalMutation = useCloseEnvironmentTerminal();
  const closeHostPathTerminalMutation = useCloseTerminal();
  const handleStartTerminal = useCallback(() => {
    if (
      !canCreateRootTerminal ||
      rootPanelTerminalTarget === null ||
      createEnvironmentTerminalMutation.isPending ||
      createHostPathTerminalMutation.isPending
    ) {
      return;
    }
    const newTab = createNewTabFixedPanelTab();
    const createTerminal =
      rootPanelTerminalTarget.kind === "environment"
        ? createEnvironmentTerminalMutation.mutateAsync({
            environmentId: rootPanelTerminalTarget.environmentId,
            cols: DEFAULT_TERMINAL_COLS,
            rows: DEFAULT_TERMINAL_ROWS,
          })
        : createHostPathTerminalMutation.mutateAsync({
            cols: DEFAULT_TERMINAL_COLS,
            rows: DEFAULT_TERMINAL_ROWS,
            target: rootPanelTerminalTarget,
          });
    void createTerminal
      .then((session) => {
        closeTab(newTab.id);
        setShouldAutoFocusTerminal(true);
        setActiveFixedTerminal(session.id);
        openCompactDrawer();
      })
      .catch(() => undefined);
  }, [
    canCreateRootTerminal,
    closeTab,
    createEnvironmentTerminalMutation,
    createHostPathTerminalMutation,
    openCompactDrawer,
    rootPanelTerminalTarget,
    setActiveFixedTerminal,
  ]);
  useAppCommandHandler("terminal.open", () => {
    if (
      !isFocusedPane ||
      !canCreateRootTerminal ||
      rootPanelTerminalTarget === null ||
      createEnvironmentTerminalMutation.isPending ||
      createHostPathTerminalMutation.isPending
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
      if (rootPanelTerminalTarget === null) {
        removeFixedTerminalTab(terminalId);
        return;
      }
      const options = {
        onSuccess: () => {
          removeFixedTerminalTab(terminalId);
        },
      };
      if (rootPanelTerminalTarget.kind === "environment") {
        closeEnvironmentTerminalMutation.mutate(
          {
            mode: "force",
            environmentId: rootPanelTerminalTarget.environmentId,
            terminalId,
          },
          options,
        );
        return;
      }
      closeHostPathTerminalMutation.mutate(
        { mode: "force", terminalId },
        options,
      );
    },
    [
      closeEnvironmentTerminalMutation,
      closeHostPathTerminalMutation,
      removeFixedTerminalTab,
      rootPanelTerminalTarget,
    ],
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
  const [openLinksInAppBrowser] = useOpenLinksInAppBrowserPreference();
  const desktopBrowserAvailable = isDesktopBrowserAvailable();
  const handleOpenPanelLink = useCallback<MarkdownPreviewLinkHandler>(
    ({ href }) => {
      if (
        rootPanelThreadId === null ||
        resolveUrlOpenTarget({
          desktopBrowserAvailable,
          openLinksInAppBrowser,
          url: href,
        }) !== "in-app-browser"
      ) {
        return false;
      }
      openBrowserTabAndReveal(href);
      return true;
    },
    [
      desktopBrowserAvailable,
      openBrowserTabAndReveal,
      openLinksInAppBrowser,
      rootPanelThreadId,
    ],
  );
  const renderRootPanelTabContent = useCallback(
    (
      tab: (typeof syncedOrderedSecondaryFileTabs)[number],
      pane: SecondaryPanelPaneRenderContext,
    ) => (
      <Suspense fallback={null}>
        <LazyRootComposePanelTabContent
          activeTabId={activeFixedSecondaryTabId}
          canCreateTerminal={canCreateRootTerminal}
          currentProjectId={projectId}
          isPanelOpen={isSecondaryPanelOpen}
          isPanelPersistedOpen={isPersistedSecondaryPanelOpen}
          isProjectless={isProjectless}
          onActivateTab={activateTab}
          onAutoFocusNewTabHandled={handleNewTabAutoFocusHandled}
          onAutoFocusTerminalHandled={handleTerminalAutoFocusHandled}
          onOpenBrowser={openBrowserTabAndReveal}
          onOpenFileTab={openTab}
          onOpenPanelLink={handleOpenPanelLink}
          onSelectFileSearchResult={handleSelectFileSearchResult}
          onSelectionAddToChat={handleRootPanelSelectionAddToChat}
          onStartTerminal={handleStartTerminal}
          pane={pane}
          primaryHostId={primaryHostId}
          pluginActions={rootPluginPanelActions}
          projectSources={projectSources}
          projects={projects}
          rootPanelEnvironmentId={rootPanelEnvironmentId}
          rootPanelThreadId={rootPanelThreadId}
          rootProjectHostId={rootProjectHostId}
          shouldAutoFocusNewTab={shouldAutoFocusNewTab}
          shouldAutoFocusTerminal={shouldAutoFocusTerminal}
          tab={tab}
          terminalTarget={rootPanelTerminalTarget}
        />
      </Suspense>
    ),
    [
      activateTab,
      activeFixedSecondaryTabId,
      canCreateRootTerminal,
      handleNewTabAutoFocusHandled,
      handleOpenPanelLink,
      handleRootPanelSelectionAddToChat,
      handleSelectFileSearchResult,
      handleStartTerminal,
      handleTerminalAutoFocusHandled,
      isPersistedSecondaryPanelOpen,
      isProjectless,
      isSecondaryPanelOpen,
      openBrowserTabAndReveal,
      openTab,
      projectId,
      primaryHostId,
      projectSources,
      projects,
      rootPanelEnvironmentId,
      rootPanelThreadId,
      rootPanelTerminalTarget,
      rootPluginPanelActions,
      rootProjectHostId,
      shouldAutoFocusNewTab,
      shouldAutoFocusTerminal,
    ],
  );
  const panelTabs = useMemo(
    () =>
      buildSecondaryPanelTabs({
        tabs: syncedOrderedSecondaryFileTabs,
        pluginActions: rootPanelNewThreadPanelActions,
        terminalsById,
        activateTab: handleActivateFileTab,
        closeTab,
        activateTerminal: handleActivateTerminalTab,
        closeTerminal: handleCloseTerminalTab,
        renderContent: renderRootPanelTabContent,
      }),
    [
      closeTab,
      handleActivateFileTab,
      handleActivateTerminalTab,
      handleCloseTerminalTab,
      renderRootPanelTabContent,
      rootPanelNewThreadPanelActions,
      syncedOrderedSecondaryFileTabs,
      terminalsById,
    ],
  );
  const rootPanelMetadataContent = useMemo(
    () => (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pt-1">
        <EmptyStatePanel className="rounded-lg">
          No thread details available.
        </EmptyStatePanel>
      </div>
    ),
    [],
  );
  const handleOpenFilePreview = useCallback(
    (relativePath: string) => {
      openWorkspaceFile({
        lineRange: null,
        path: relativePath,
        source: { kind: "working-tree" },
        statusLabel: null,
      });
    },
    [openWorkspaceFile],
  );
  const [isPhoneSearchOpen, setPhoneSearchOpen] = useState(false);
  const closePhoneSearch = useCallback(() => setPhoneSearchOpen(false), []);
  // Widening past the phone breakpoint closes it, so nothing stays hidden behind it.
  useEffect(() => {
    if (!isCompactViewport) setPhoneSearchOpen(false);
  }, [isCompactViewport]);
  const showPinnedToggle =
    !isHidden &&
    (paneContext?.secondaryPanelHost ?? null) === null &&
    (!isSecondaryPanelOpen || isCompactViewport);
  // A phone's home has search where the desktop has the right panel toggle (its terminal and browser need the Mac's
  // screen, not a phone's).
  const rootPanelToggle = showPinnedToggle && isCompactViewport ? (
    <div
      className={`fixed z-40 mt-[var(--room-update-banner-height,0px)] ${ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS}`}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={HEADER_ICON_BUTTON_CLASS}
        aria-label="Search threads"
        onClick={() => setPhoneSearchOpen(true)}
      >
        <Icon name="Search" />
      </Button>
    </div>
  ) : showPinnedToggle ? (
    <div
      className={`fixed z-40 mt-[var(--room-update-banner-height,0px)] ${ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS} ${
        isSecondaryPanelOpen ? "pointer-events-none invisible" : ""
      }`}
    >
      <RootComposeRightPanelToggle
        isOpen={isSecondaryPanelOpen}
        onToggle={handleToggleSecondaryPanel}
      />
    </div>
  ) : null;
  const isForkDraft = forkSeed !== null;
  useEffect(() => {
    if (isHidden || !startedComposing) return;
    if (isProviderCliVersionBlocked) return;
    if (isPointerCoarse) return;
    const handle = window.requestAnimationFrame(focusPromptBox);
    return () => window.cancelAnimationFrame(handle);
  }, [
    isHidden,
    isProviderCliVersionBlocked,
    isPointerCoarse,
    focusPromptBox,
    startedComposing,
  ]);
  const [machineSetupTarget, setMachineSetupTarget] =
    useState<ProjectMachineSetupDialogTarget | null>(null);
  const currentProjectName = currentProject?.name ?? null;
  const currentProjectGitRemoteUrl = currentProject?.gitRemoteUrl ?? null;
  const handleRequestMachineSetup = useCallback(
    (setupHost: Host) => {
      if (!projectId || currentProjectName === null) return;
      setMachineSetupTarget({
        projectId,
        projectName: currentProjectName,
        gitRemoteUrl: currentProjectGitRemoteUrl,
        hostId: setupHost.id,
        hostName: setupHost.name,
      });
    },
    [currentProjectGitRemoteUrl, currentProjectName, projectId],
  );
  const handleMachineSetupComplete = useCallback(
    ({ hostId: setUpHostId }: ProjectMachineSetupCompletion) => {
      setMachineSetupTarget(null);
      if (parsedEnvironment?.type === "provider") {
        setEnvironmentSelectionValue(
          encodeProviderValue(parsedEnvironment.environmentProviderId),
          setUpHostId,
        );
        return;
      }
      setEnvironmentSelectionValue(
        encodeProviderValue(PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID),
        setUpHostId,
      );
    },
    [parsedEnvironment, setEnvironmentSelectionValue],
  );
  const handleCancelForkDraft = useCallback(() => {
    setForkSeed(null);
    window.requestAnimationFrame(focusPromptBox);
  }, [focusPromptBox, setForkSeed]);

  const promptHeader = useMemo(() => {
    if (forkSeed === null) {
      return null;
    }
    return (
      <div className="flex">
        <div
          aria-label={`Forking ${forkSeed.sourceThreadTitle}`}
          className="-ml-1.5 inline-flex h-7 max-w-full items-center gap-1.5 rounded-full bg-muted py-0 pl-2.5 pr-1 text-xs font-medium text-muted-foreground"
        >
          <Icon name="Fork" className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">
            Forking {forkSeed.sourceThreadTitle}
          </span>
          <button
            type="button"
            aria-label="Cancel fork"
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={handleCancelForkDraft}
          >
            <Icon name="X" className="size-3" aria-hidden />
          </button>
        </div>
      </div>
    );
  }, [forkSeed, handleCancelForkDraft]);

  const promptBanner = useMemo(() => {
    if (!isProviderCliVersionBlocked || selectedProviderCliStatus === null) {
      return null;
    }
    return (
      <ProviderCliVersionBanner
        displayName={selectedProviderCliStatus.displayName}
        currentVersion={selectedProviderCliStatus.currentVersion}
        minimumSupportedVersion={
          selectedProviderCliStatus.minimumSupportedVersion
        }
        canUpdate={selectedProviderCliIssue !== null}
        updating={
          rootProjectHostId !== null &&
          busyJobKeys.has(
            providerCliJobKey(rootProjectHostId, selectedProviderId),
          )
        }
        onUpdate={handleUpdateProviderCli}
      />
    );
  }, [
    rootProjectHostId,
    handleUpdateProviderCli,
    isProviderCliVersionBlocked,
    busyJobKeys,
    selectedProviderCliIssue,
    selectedProviderCliStatus,
    selectedProviderId,
  ]);

  const machineSetupDialog = (
    <ProjectMachineSetupDialog
      target={isHidden ? null : machineSetupTarget}
      onOpenChange={(open) => {
        if (!open) setMachineSetupTarget(null);
      }}
      onComplete={handleMachineSetupComplete}
    />
  );

  const setFirstAgentPromptText = useCallback(
    (text: string) => {
      promptDraft.setTextAndMentions(text, []);
    },
    [promptDraft],
  );
  const clearFirstAgentPromptIfUnchanged = useCallback(
    (expectedText: string) => {
      if (promptDraft.getCurrent().text === expectedText) {
        promptDraft.clear();
      }
    },
    [promptDraft],
  );
  const getFirstAgentPromptText = useCallback(
    () => promptDraft.getCurrent().text,
    [promptDraft],
  );
  const firstAgent = useFirstAgentCountdown({
    promptText: promptDraft.text,
    getPromptText: getFirstAgentPromptText,
    setPromptText: setFirstAgentPromptText,
    clearPromptIfUnchanged: clearFirstAgentPromptIfUnchanged,
    selectionKey: selectedProviderId
      ? `${projectId ?? ""}\0${selectedProviderId}\0${parsedEnvironment?.type ?? ""}:${parsedEnvironment?.type === "provider" ? parsedEnvironment.environmentProviderId : parsedEnvironment?.type === "reuse" ? (parsedEnvironment.environmentId ?? "") : ""}`
      : undefined,
  });

  if (!projects && sidebarNavigationError) {
    return <ProjectsLoadError />;
  }

  const renderedPromptBox = renderPromptBox({
    id: "root-compose-prompt",
    autoFocus: !isHidden && !isProviderCliVersionBlocked,
    allowSoftKeyboardAutoFocus: isCompactViewport,
    banner: promptBanner ?? <DesktopUpdateCard attached={false} />,
    header: promptHeader,
    blockedReason: isProviderCliVersionBlocked
      ? `Update ${selectedProviderCliStatus?.displayName ?? selectedProviderId} before starting a thread.`
      : undefined,
    resolveMentionLink,
    pluginComposerHost,
    textEffects: promptTextEffects,
    allowNoProject: true,
    createProject: {
      onCreate: quickCreateProject.openCreateDialog,
      onOpen: handleProjectPickerOpen,
      disabled:
        !quickCreateProject.isAvailable || quickCreateProject.isCreating,
      isCreating: quickCreateProject.isCreating,
      suggestions: projectSuggestions,
    },
    onRequestMachineSetup: handleRequestMachineSetup,
    locks: {
      project: isForkDraft,
      baseBranch: isForkDraft,
    },
  });

  // The first agent's count-off: a thin ring draws around the send button (app.css), then the prompt sends itself.
  // The wrapper is always there, so the box is not rebuilt (and does not lose focus) when the count-off starts or ends.
  const promptBox = (
    <div
      className="contents"
      data-first-agent-countdown={
        firstAgent.launch
          ? firstAgent.sending
            ? "sending"
            : "counting"
          : undefined
      }
      style={
        {
          "--room-send-ring-duration": `${FIRST_AGENT_COUNTDOWN_SECONDS}s`,
        } as CSSProperties
      }
    >
      {renderedPromptBox}
    </div>
  );

  return (
    <>
      <BrowserTabLifecycleObserver
        browserTabs={browserTabs}
        threadId={ROOT_COMPOSE_FIXED_PANEL_STATE_ID}
      />
      <RootComposePanelCommandHandlers
        isFocused={isFocusedPane}
        onClose={handleCloseWindowRequest}
        onToggle={handleToggleSecondaryPanel}
      />
      {machineSetupDialog}
      {rootPanelToggle}
      <PluginComposerHostProvider value={pluginComposerHost}>
        <UrlOpenRoutingProvider
          openInAppBrowser={
            desktopBrowserAvailable && rootPanelThreadId !== null
              ? openBrowserTabAndReveal
              : null
          }
        >
          <AppNavigationHostProvider capabilities={appNavigationCapabilities}>
            <RootComposeSecondaryContent
              footer={connectionFooter}
              contentClassName={
                ROOT_COMPOSE_SIDEBAR_ACTION_ALIGNED_TOP_PADDING_CLASS
              }
              compactScrollContent={
                isCompactViewport ? (
                  <RootComposeMobileRecents
                    highlightedThreadId={lastCreatedThreadId}
                    isSearchOpen={isPhoneSearchOpen}
                    onCloseSearch={closePhoneSearch}
                    projectNamesById={mobileRecentProjectNamesById}
                    providersById={mobileRecentProvidersById}
                    showCreatingRow={isSubmitting}
                    threads={mobileRecentThreads}
                  />
                ) : null
              }
              isSecondaryPanelOpen={isSecondaryPanelOpen}
              onToggleSecondaryPanel={handleToggleSecondaryPanel}
              secondaryPanel={{
                activeTab: activeFixedSecondaryTab,
                canUseGitUi: false,
                environmentId: rootPanelEnvironmentId ?? undefined,
                metadataContent: rootPanelMetadataContent,
                workspaceRootPath:
                  rootPanelEnvironment?.path ??
                  (rootPanelTerminalTarget?.kind === "host_path"
                    ? (rootPanelTerminalTarget.cwd ?? undefined)
                    : undefined),
                tabs: panelTabs,
                splitPanelStateId: ROOT_COMPOSE_FIXED_PANEL_STATE_ID,
                renderBrowserDeck,
                isOpen: isSecondaryPanelOpen,
                fixedTabs: [],
                showConversationCollapseControl: false,
                onClose: closeSecondaryPanel,
                onCollapse: closeSecondaryPanel,
                onTabReorder: reorderTab,
                onOpenNewTab: handleOpenNewTab,
                onOpenFilePreview: handleOpenFilePreview,
                onSelectionAddToChat: handleRootPanelSelectionAddToChat,
                onPanelFocus: touchFixedPanelTabsState,
              }}
            >
              <RootComposeWelcome
                sidebarNavigation={sidebarNavigation}
                draft={promptDraft}
                isForkActive={isForkDraft}
                isSubmitting={isSubmitting}
                isNavigationReady={sidebarNavigation !== undefined}
                currentProjectName={currentProject?.name}
                selectedProviderName={selectedProviderDisplayName}
                onSelectStarterPrompt={handleSelectStarterPrompt}
              />
              {promptBox}
            </RootComposeSecondaryContent>
          </AppNavigationHostProvider>
        </UrlOpenRoutingProvider>
      </PluginComposerHostProvider>
    </>
  );
}
