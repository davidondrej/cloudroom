import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { useAtom, useStore } from "jotai";
import { useLocation, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
  PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
  buildForkThreadRequest,
  getRootComposeRoutePath,
  getThreadRoutePath,
  type ForkThreadCreateSeed,
  type PromptDraftAttachment,
} from "@cloudroom/client-core";
import type { Host, ProviderInfo } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import { ProjectMachineSetupDialog, type ProjectMachineSetupCompletion, type ProjectMachineSetupDialogTarget } from "@/components/dialogs/ProjectMachineSetupDialog";
import { HEADER_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import { DesktopUpdateCard } from "@/components/layout/DesktopUpdateBanner";
import { encodeProviderValue, encodeReuseValue } from "@/components/pickers/environment-picker-value";
import { PluginComposerHostProvider } from "@/components/plugin/plugin-composer-host";
import { ProviderCliVersionBanner } from "@/components/promptbox/banner/ProviderCliVersionBanner";
import { NewThreadComposer, type NewThreadComposerState, type NewThreadComposerSubmission } from "@/components/promptbox/NewThreadComposer";
import { buildProviderCliIssue, hasProviderCliAction, useProviderCliInstallRunner } from "@/components/provider-cli/provider-cli-install";
import { autoStartProviderCliInstall, providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { preloadThreadSecondaryPanel } from "@/components/right-panel/shell/lazy-chunks";
import { RIGHT_PANEL_TOGGLE_ICON_NAME } from "@/components/right-panel/shell/panel-tokens";
import { BrowserTabLifecycleObserver } from "@/components/right-panel/tabs/browser-visibility";
import { PageShell } from "@/components/ui/page-shell.js";
import { useCreateThread } from "@/hooks/mutations/thread-runtime-mutations";
import { useProjectSuggestions } from "@/hooks/queries/cloudroom-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useHostProviderCliStatus, useSystemProviders } from "@/hooks/queries/system-queries";
import { prefetchThreadTimeline } from "@/hooks/queries/thread-queries";
import { FIRST_AGENT_COUNTDOWN_SECONDS, claimFirstAgentSubmit, reportFirstAgentStep, useFirstAgentCountdown } from "@/hooks/useFirstAgent";
import { useQuickCreateProjectController } from "@/hooks/useQuickCreateProject";
import { rootComposeIntentAtom, useRootComposeProjectId } from "@/lib/composer/new-thread";
import { requestComposerFocus, subscribeComposerFocusRequests } from "@/lib/composer/registry";
import { UrlOpenRoutingProvider } from "@/lib/links/open-url";
import { recordModelPickAtom } from "@/lib/model-usage";
import { useNewThreadOpenTiming, useSlowRenderSpan } from "@/lib/perf";
import { useNavigateToThreadAfterCreatePreference } from "@/lib/settings/preferences";
import { AppNavigationHostProvider } from "@/lib/shell/navigation";
import {
  buildMobileRecentThreads,
  hasSingleUseRootComposeTargetState,
  readExecutionTargetFromLocationState,
  readForkThreadCreateSeedFromLocationState,
  readInitialPromptFromLocationState,
  readReuseEnvironmentIdFromLocationState,
  readRootComposeSectionTargetFromLocationState,
  readSectionIdFromLocationState,
  shouldNavigateAfterThreadCreate,
  shouldReplaceInitialPromptFromLocationState,
  shouldStartComposingFromLocationState,
} from "./compose-helpers";
import { readInitialPromptFromSearch, stripInitialPromptFromSearch } from "./compose-initial-prompt";
import { RootComposeMobileRecents } from "./compose-mobile-recents";
import { RootComposePanelCommandHandlers } from "./compose-panel-commands";
import { ROOT_COMPOSE_FIXED_PANEL_STATE_ID } from "./compose-panel-tab";
import { ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS, RootComposeSecondaryContent } from "./compose-secondary-layout";
import type { StartingThread, StartingThreadMessage } from "../StartingThread";
import { useOptionalPaneContext } from "../thread-detail/PaneContext";
import { useNewThreadPinCommand } from "../thread-detail/ThreadPinCommandHandler";
import { useRootComposePanel } from "./use-compose-panel";

export {
  buildMobileRecentThreads,
  buildRootComposeTerminalSessions,
  canCreateRootComposeTerminal,
  hasSingleUseRootComposeTargetState,
  readInitialPromptFromLocationState,
  readRootComposeSectionTargetFromLocationState,
  readSectionIdFromLocationState,
  shouldNavigateAfterThreadCreate,
  shouldReplaceInitialPromptFromLocationState,
  shouldStartComposingFromLocationState,
} from "./compose-helpers";

const PREFETCH_TIMEOUT_MS = 5_000;

export function RootComposeRightPanelToggle({ isOpen, onToggle }: { isOpen: boolean; onToggle: () => void }) {
  const shortcut = useAppCommandShortcut("panel.toggle");
  const label = isOpen ? "Hide right panel" : "Show right panel";

  useEffect(() => {
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(preloadThreadSecondaryPanel, { timeout: 1_000 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(preloadThreadSecondaryPanel, 1_000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={`${HEADER_ICON_BUTTON_CLASS} relative`}
      aria-label={shortcut ? `${label} (${shortcut.label})` : label}
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
      aria-expanded={isOpen}
      onFocus={preloadThreadSecondaryPanel}
      onPointerDown={preloadThreadSecondaryPanel}
      onClick={onToggle}
    >
      <Icon name={RIGHT_PANEL_TOGGLE_ICON_NAME} />
      <AppCommandShortcutHint shortcut={shortcut} className="absolute right-full mr-1" />
    </Button>
  );
}

function SidebarLoadFailure() {
  const { refetch, isFetching } = useSidebarNavigation();
  return (
    <PageShell contentClassName="min-h-full items-center justify-center">
      <div className="flex flex-col items-center gap-3 py-12">
        <p className="text-center text-sm text-destructive">Failed to load projects.</p>
        <Button variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    </PageShell>
  );
}

interface ComposeSessionBridge {
  composingActive: boolean;
  forkSeed: ForkThreadCreateSeed | null;
  lastCreatedId: string | null;
  selectedProjectId: string;
  setComposingActive: (active: boolean) => void;
  setForcedTarget: (target: "local" | "cloud" | null) => void;
  setForkSeed: (seed: ForkThreadCreateSeed | null) => void;
  setSectionId: (id: string | null) => void;
  setSelectedProjectId: (id: string) => void;
}

export function RootComposeView() {
  useSlowRenderSpan("compose");
  const { isHidden = false, isSplitPane = false } = useOptionalPaneContext() ?? {};
  useNewThreadOpenTiming(!isHidden);

  const [selectedProjectId, setSelectedProjectId] = useRootComposeProjectId();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const createThread = useCreateThread();
  const store = useStore();
  const pinIfRequested = useNewThreadPinCommand(createThread.isPending);
  const [navigateAfterCreate] = useNavigateToThreadAfterCreatePreference();

  const [sectionId, setSectionId] = useState<string | null>(() => (isHidden ? null : readSectionIdFromLocationState(location.state)));
  const [lastCreatedId, setLastCreatedId] = useState<string | null>(null);
  const [composingActive, setComposingActive] = useState(() => !isHidden && shouldStartComposingFromLocationState(location.state));
  const [forkSeed, setForkSeed] = useState<ForkThreadCreateSeed | null>(() => (isHidden ? null : readForkThreadCreateSeedFromLocationState(location.state)));
  const [forcedTarget, setForcedTarget] = useState<"local" | "cloud" | null>(() => (isHidden ? null : readExecutionTargetFromLocationState(location.state)));

  // Preload StartingThread ahead of Send to avoid a Suspense blank frame.
  const [StartingComponent, setStartingComponent] = useState<typeof StartingThread | null>(null);
  useEffect(() => {
    void import("../StartingThread").then((m) => setStartingComponent(() => m.StartingThread), () => undefined);
  }, []);

  const [startingState, setStartingState] = useState<(StartingThreadMessage & { visitKey: string }) | null>(null);
  if (startingState && (isHidden || startingState.visitKey !== location.key)) setStartingState(null);

  const [wasHidden, setWasHidden] = useState(isHidden);
  if (wasHidden !== isHidden) {
    setWasHidden(isHidden);
    if (isHidden) {
      setSectionId(null);
      setForkSeed(null);
      setForcedTarget(null);
    }
  }

  const onProjectSelect = useCallback((id: string) => { setForkSeed(null); setSelectedProjectId(id); }, [setSelectedProjectId]);

  const onSubmitThread = useCallback(
    async (submission: NewThreadComposerSubmission) => {
      const willNavigate = shouldNavigateAfterThreadCreate({ isForkDraft: forkSeed !== null, navigateToThreadAfterCreate: navigateAfterCreate });
      const { sendAt, modelDefaultReasoning, ...rest } = submission;
      const baseFields = modelDefaultReasoning ? { ...rest, reasoningLevel: undefined } : rest;
      const shouldPin = sectionId === "pinned";

      const singleText = submission.input.length === 1 && submission.input[0]?.type === "text" ? submission.input[0].text : "";
      const firstAgent = forkSeed === null && sendAt === undefined ? claimFirstAgentSubmit(store, singleText) : null;
      const payload = firstAgent
        ? firstAgent.request
        : forkSeed === null
          ? { ...baseFields, ...(sectionId && !shouldPin ? { sectionId } : {}), ...(shouldPin ? { pinned: true } : {}) }
          : buildForkThreadRequest({
              ...forkSeed,
              environment: submission.environment,
              executionTarget: submission.executionTarget,
              requestId: submission.requestId,
              input: submission.input,
              model: submission.model,
              permissionMode: submission.permissionMode,
              pluginSubmission: submission.pluginSubmission,
              providerId: submission.providerId,
              reasoningLevel: submission.reasoningLevel,
              serviceTier: submission.serviceTier,
            });

      const showStarting = willNavigate && !isSplitPane && forkSeed === null && sendAt === undefined && submission.pluginSubmission === undefined;
      const visitKey = location.key;
      const userLeft = () => showStarting && (window.history.state?.key ?? "default") !== visitKey;
      if (showStarting) setStartingState({ input: submission.input, projectId: submission.projectId, sentAt: Date.now(), visitKey });

      try {
        const created = await createThread.mutateAsync(sendAt === undefined ? payload : { ...payload, sendAt });
        if (firstAgent) reportFirstAgentStep("done", firstAgent.inCloud ? "cloud" : "local");
        else if (forkSeed === null && submission.model) store.set(recordModelPickAtom, submission.providerId, submission.model);

        await pinIfRequested(created.id, shouldPin, created.pinnedAt !== null);
        setLastCreatedId(created.id);

        if (showStarting) {
          let ready = false;
          void prefetchThreadTimeline(queryClient, created.id).then(() => { ready = true; });
          const end = Date.now() + PREFETCH_TIMEOUT_MS;
          while (!ready && !userLeft() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
        }

        if (userLeft()) return;
        setForkSeed(null);
        setSectionId(null);
        if (willNavigate) navigate(getThreadRoutePath({ projectId: created.projectId, threadId: created.id }));
      } catch (err) {
        setStartingState(null);
        if (firstAgent) reportFirstAgentStep("skipped", "failed");
        throw err;
      }
    },
    [createThread, forkSeed, isSplitPane, location.key, navigate, navigateAfterCreate, pinIfRequested, queryClient, sectionId, store],
  );

  const composerSeed = useMemo(() => {
    if (!forkSeed) return forcedTarget ? { executionTarget: forcedTarget } : undefined;
    return {
      providerId: forkSeed.providerId,
      model: forkSeed.model,
      reasoningLevel: forkSeed.reasoningLevel,
      serviceTier: forkSeed.serviceTier,
      permissionMode: forkSeed.permissionMode,
      ...(forkSeed.environmentId === null
        ? { executionTarget: "cloud" as const }
        : { environment: { type: "reuse" as const, environmentId: forkSeed.environmentId } }),
    };
  }, [forcedTarget, forkSeed]);

  const bridge: ComposeSessionBridge = {
    composingActive,
    forkSeed,
    lastCreatedId,
    selectedProjectId,
    setComposingActive,
    setForcedTarget,
    setForkSeed,
    setSectionId,
    setSelectedProjectId,
  };

  return (
    <NewThreadComposer
      projectId={selectedProjectId}
      onProjectChange={onProjectSelect}
      draftStorage={{ kind: "new-thread" }}
      selectionScope="new-thread"
      seed={composerSeed}
      resetKey={forkSeed?.sourceThreadId ?? null}
      preferReadyProviderWhenUnset={forkSeed === null}
      onSubmit={onSubmitThread}
    >
      {(composer) =>
        StartingComponent && startingState ? (
          <StartingComponent input={startingState.input} projectId={startingState.projectId} sentAt={startingState.sentAt} />
        ) : (
          <ComposeWorkspace composer={composer} bridge={bridge} />
        )
      }
    </NewThreadComposer>
  );
}

function ComposeWorkspace({ composer, bridge }: { composer: NewThreadComposerState; bridge: ComposeSessionBridge }) {
  const pane = useOptionalPaneContext();
  const isFocusedPane = pane?.isFocused ?? true;
  const isHidden = pane?.isHidden ?? false;
  const location = useLocation();
  const navigate = useNavigate();
  const isCoarse = usePointerCoarse();
  const isCompact = useIsCompactViewport();
  const quickCreate = useQuickCreateProjectController();

  const [pickerOpened, setPickerOpened] = useState(false);
  const suggestions = useProjectSuggestions(!isHidden && pickerOpened);
  const [composeIntent, setComposeIntent] = useAtom(rootComposeIntentAtom);

  const {
    projectId,
    projects,
    sidebarNavigation,
    sidebarNavigationError,
    currentProject,
    parsedEnvironment,
    projectHostId,
    panelThreadId,
    selectedProviderId,
    promptDraft,
    focusPromptBox,
    pluginComposerHost: baseComposerHost,
    textEffects,
    isSubmitting,
    seedEnvironmentSelectionValue,
    setEnvironmentSelectionValue,
    setProviderModelReasoning,
    setPermissionMode,
    renderPromptBox,
    connectionFooter,
  } = composer;

  const pluginComposerHost = useMemo(
    () => ({ ...baseComposerHost, focus: () => requestComposerFocus(promptDraft.storageKey) }),
    [baseComposerHost, promptDraft.storageKey],
  );

  const {
    selectedProjectId: bridgeProjectId,
    setComposingActive,
    setForcedTarget,
    setForkSeed,
    setSectionId,
    setSelectedProjectId,
  } = bridge;

  useEffect(() => {
    if (projectId !== bridgeProjectId) setSelectedProjectId(projectId);
  }, [bridgeProjectId, projectId, setSelectedProjectId]);

  useEffect(
    () =>
      subscribeComposerFocusRequests(promptDraft.storageKey, () => {
        setComposingActive(true);
        window.requestAnimationFrame(focusPromptBox);
      }),
    [focusPromptBox, promptDraft.storageKey, setComposingActive],
  );

  const onSelectionAddToChat = useCallback(
    (text: string, attachments?: readonly PromptDraftAttachment[]) => {
      promptDraft.addQuote(text, attachments);
      setComposingActive(true);
      window.requestAnimationFrame(focusPromptBox);
    },
    [focusPromptBox, promptDraft, setComposingActive],
  );

  const { setDraft, restoreIfEmpty } = promptDraft;

  useEffect(() => {
    if (isHidden || !isFocusedPane || !composeIntent) return;
    setSectionId(composeIntent.sectionId);
    setForkSeed(null);
    setForcedTarget(null);
    if (composeIntent.focusPrompt) {
      setComposingActive(true);
      if (!isCoarse) focusPromptBox();
    }
    setComposeIntent(null);
  }, [composeIntent, focusPromptBox, isCoarse, isFocusedPane, isHidden, setComposeIntent, setComposingActive, setForcedTarget, setForkSeed, setSectionId]);

  useEffect(() => {
    if (isHidden) return;
    const fromSearch = readInitialPromptFromSearch(location.search);
    if (fromSearch === null) return;
    setComposingActive(true);
    setDraft({ text: fromSearch, mentions: [], attachments: [] });
    navigate(getRootComposeRoutePath() + stripInitialPromptFromSearch(location.search), { replace: true, state: location.state });
  }, [isHidden, location.search, location.state, navigate, setComposingActive, setDraft]);

  useEffect(() => {
    if (isHidden || !hasSingleUseRootComposeTargetState(location.state)) return;
    const sectionTarget = readRootComposeSectionTargetFromLocationState(location.state);
    const reuseEnvId = readReuseEnvironmentIdFromLocationState(location.state);
    const nextFork = readForkThreadCreateSeedFromLocationState(location.state);
    const nextTarget = readExecutionTargetFromLocationState(location.state);

    if (shouldStartComposingFromLocationState(location.state)) setComposingActive(true);
    if (sectionTarget?.kind === "set") setSectionId(sectionTarget.sectionId);
    else if (sectionTarget?.kind === "clear") setSectionId(null);

    setForcedTarget(nextTarget);
    if (nextTarget ?? nextFork) seedEnvironmentSelectionValue(null);
    if (reuseEnvId !== null) seedEnvironmentSelectionValue(encodeReuseValue(reuseEnvId));
    if (nextFork) {
      setForkSeed(nextFork);
      setSelectedProjectId(nextFork.projectId);
      setProviderModelReasoning(nextFork);
      setPermissionMode(nextFork.permissionMode);
      if (nextFork.environmentId !== null) seedEnvironmentSelectionValue(encodeProviderValue(GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID));
    }
    navigate(getRootComposeRoutePath() + location.search, { replace: true, state: null });
  }, [isHidden, location.search, location.state, navigate, seedEnvironmentSelectionValue, setComposingActive, setForcedTarget, setForkSeed, setPermissionMode, setProviderModelReasoning, setSectionId, setSelectedProjectId]);

  useEffect(() => {
    if (isHidden) return;
    const seedText = readInitialPromptFromLocationState(location.state);
    if (seedText === null) return;
    const draft = { text: seedText, mentions: [], attachments: [] };
    if (shouldReplaceInitialPromptFromLocationState(location.state)) setDraft(draft);
    else restoreIfEmpty(draft);
    const raw = location.state as { executionTarget?: unknown; sectionId?: unknown };
    navigate(getRootComposeRoutePath() + location.search, {
      replace: true,
      state: { focusPrompt: true, ...("sectionId" in raw ? { sectionId: raw.sectionId } : {}), ...("executionTarget" in raw ? { executionTarget: raw.executionTarget } : {}) },
    });
  }, [isHidden, location.search, location.state, navigate, restoreIfEmpty, setDraft]);

  const wantsFocus = shouldStartComposingFromLocationState(location.state);
  useEffect(() => {
    if (isHidden || !wantsFocus || isCoarse) return;
    const raf = window.requestAnimationFrame(focusPromptBox);
    return () => window.cancelAnimationFrame(raf);
  }, [focusPromptBox, isCoarse, isHidden, location.key, wantsFocus]);

  const cliQuery = useHostProviderCliStatus({ hostId: projectHostId, enabled: !isHidden && projectHostId !== null });
  const { busyJobKeys, startInstall } = useProviderCliInstallRunner();
  const cliStatus = cliQuery.data?.[selectedProviderId] ?? null;
  const cliBlocked = cliStatus?.versionUnsupported === true;
  const cliIssue = useMemo(() => {
    if (!cliBlocked || !cliStatus) return null;
    const built = buildProviderCliIssue({ provider: selectedProviderId, status: cliStatus });
    return built && hasProviderCliAction(built) ? built : null;
  }, [cliBlocked, cliStatus, selectedProviderId]);

  useEffect(() => {
    if (cliIssue && projectHostId !== null) autoStartProviderCliInstall({ hostId: projectHostId, issue: cliIssue });
  }, [cliIssue, projectHostId]);

  useEffect(() => {
    if (isHidden || !bridge.composingActive || cliBlocked || isCoarse) return;
    const raf = window.requestAnimationFrame(focusPromptBox);
    return () => window.cancelAnimationFrame(raf);
  }, [bridge.composingActive, cliBlocked, focusPromptBox, isCoarse, isHidden]);

  const panel = useRootComposePanel({ composer, isCompact, isFocusedPane, isHidden, onSelectionAddToChat });

  const mobileThreads = useMemo(() => (isCompact ? buildMobileRecentThreads({ sidebarNavigation }) : []), [isCompact, sidebarNavigation]);
  const systemProviders = useSystemProviders().data;
  const providersById = useMemo(
    () => new Map<string, ProviderInfo>(isCompact ? (systemProviders ?? []).map((p) => [p.id, p]) : []),
    [isCompact, systemProviders],
  );
  const projectNamesById = useMemo(() => {
    if (!isCompact || !sidebarNavigation) return new Map<string, string>();
    return new Map<string, string>([
      [sidebarNavigation.personalProject.id, sidebarNavigation.personalProject.name],
      ...sidebarNavigation.projects.map((p): [string, string] => [p.id, p.name]),
    ]);
  }, [isCompact, sidebarNavigation]);

  const [phoneSearchOpen, setPhoneSearchOpen] = useState(false);
  useEffect(() => {
    if (!isCompact) setPhoneSearchOpen(false);
  }, [isCompact]);

  const [setupTarget, setSetupTarget] = useState<ProjectMachineSetupDialogTarget | null>(null);
  const onRequestMachineSetup = useCallback(
    (host: Host) => {
      if (!projectId || !currentProject) return;
      setSetupTarget({ projectId, projectName: currentProject.name, gitRemoteUrl: currentProject.gitRemoteUrl, hostId: host.id, hostName: host.name });
    },
    [currentProject, projectId],
  );
  const onMachineSetupDone = useCallback(
    ({ hostId }: ProjectMachineSetupCompletion) => {
      setSetupTarget(null);
      const id = parsedEnvironment?.type === "provider" ? parsedEnvironment.environmentProviderId : PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID;
      setEnvironmentSelectionValue(encodeProviderValue(id), hostId);
    },
    [parsedEnvironment, setEnvironmentSelectionValue],
  );

  const envKey =
    parsedEnvironment?.type === "provider"
      ? parsedEnvironment.environmentProviderId
      : parsedEnvironment?.type === "reuse"
        ? (parsedEnvironment.environmentId ?? "")
        : "";
  const firstAgent = useFirstAgentCountdown({
    promptText: promptDraft.text,
    getPromptText: useCallback(() => promptDraft.getCurrent().text, [promptDraft]),
    setPromptText: useCallback((text: string) => promptDraft.setTextAndMentions(text, []), [promptDraft]),
    clearPromptIfUnchanged: useCallback((expected: string) => { if (promptDraft.getCurrent().text === expected) promptDraft.clear(); }, [promptDraft]),
    selectionKey: selectedProviderId ? `${projectId ?? ""}\0${selectedProviderId}\0${parsedEnvironment?.type ?? ""}:${envKey}` : undefined,
  });

  if (!projects && sidebarNavigationError) return <SidebarLoadFailure />;

  const isFork = bridge.forkSeed !== null;
  const cliBanner =
    cliBlocked && cliStatus ? (
      <ProviderCliVersionBanner
        displayName={cliStatus.displayName}
        currentVersion={cliStatus.currentVersion}
        minimumSupportedVersion={cliStatus.minimumSupportedVersion}
        canUpdate={cliIssue !== null}
        updating={projectHostId !== null && busyJobKeys.has(providerCliJobKey(projectHostId, selectedProviderId))}
        onUpdate={() => cliIssue && projectHostId !== null && startInstall({ hostId: projectHostId, issue: cliIssue })}
      />
    ) : null;

  const forkHeader = bridge.forkSeed ? (
    <div className="flex">
      <div aria-label={`Forking ${bridge.forkSeed.sourceThreadTitle}`} className="-ml-1.5 inline-flex h-7 max-w-full items-center gap-1.5 rounded-full bg-muted py-0 pl-2.5 pr-1 text-xs font-medium text-muted-foreground">
        <Icon name="Fork" className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">Forking {bridge.forkSeed.sourceThreadTitle}</span>
        <button
          type="button"
          aria-label="Cancel fork"
          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => { bridge.setForkSeed(null); window.requestAnimationFrame(focusPromptBox); }}
        >
          <Icon name="X" className="size-3" aria-hidden />
        </button>
      </div>
    </div>
  ) : null;

  const showCornerToggle = !isHidden && (pane?.secondaryPanelHost ?? null) === null && (!panel.isPanelOpen || isCompact);

  return (
    <>
      <BrowserTabLifecycleObserver browserTabs={panel.browserTabs} threadId={ROOT_COMPOSE_FIXED_PANEL_STATE_ID} />
      <RootComposePanelCommandHandlers isFocused={isFocusedPane} onClose={panel.handleCloseRequest} onToggle={panel.togglePanel} />
      <ProjectMachineSetupDialog target={isHidden ? null : setupTarget} onOpenChange={(open) => !open && setSetupTarget(null)} onComplete={onMachineSetupDone} />

      {showCornerToggle ? (
        <div
          className={`fixed z-40 mt-[var(--room-update-banner-height,0px)] ${ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS} ${!isCompact && panel.isPanelOpen ? "pointer-events-none invisible" : ""}`}
        >
          {isCompact ? (
            <Button type="button" variant="ghost" size="icon" className={HEADER_ICON_BUTTON_CLASS} aria-label="Search threads" onClick={() => setPhoneSearchOpen(true)}>
              <Icon name="Search" />
            </Button>
          ) : (
            <RootComposeRightPanelToggle isOpen={panel.isPanelOpen} onToggle={panel.togglePanel} />
          )}
        </div>
      ) : null}

      <PluginComposerHostProvider value={pluginComposerHost}>
        <UrlOpenRoutingProvider openInAppBrowser={panel.desktopBrowserAvailable && panelThreadId !== null ? panel.openBrowserAndReveal : null}>
          <AppNavigationHostProvider capabilities={panel.navigationCapabilities}>
            <RootComposeSecondaryContent
              footer={connectionFooter}
              contentClassName="pt-14"
              compactScrollContent={
                isCompact ? (
                  <RootComposeMobileRecents
                    highlightedThreadId={bridge.lastCreatedId}
                    isSearchOpen={phoneSearchOpen}
                    onCloseSearch={() => setPhoneSearchOpen(false)}
                    projectNamesById={projectNamesById}
                    providersById={providersById}
                    showCreatingRow={isSubmitting}
                    threads={mobileThreads}
                  />
                ) : null
              }
              isSecondaryPanelOpen={panel.isPanelOpen}
              onToggleSecondaryPanel={panel.togglePanel}
              secondaryPanel={panel.secondaryPanelProps}
            >
              <div
                className="contents"
                data-first-agent-countdown={firstAgent.launch ? (firstAgent.sending ? "sending" : "counting") : undefined}
                style={{ "--room-send-ring-duration": `${FIRST_AGENT_COUNTDOWN_SECONDS}s` } as CSSProperties}
              >
                {renderPromptBox({
                  id: "root-compose-prompt",
                  autoFocus: !isHidden && !cliBlocked,
                  allowSoftKeyboardAutoFocus: isCompact,
                  banner: cliBanner ?? <DesktopUpdateCard attached={false} />,
                  header: forkHeader,
                  blockedReason: cliBlocked ? `Update ${cliStatus?.displayName ?? selectedProviderId} before starting a thread.` : undefined,
                  resolveMentionLink: panel.resolveMentionLink,
                  pluginComposerHost,
                  textEffects,
                  allowNoProject: true,
                  createProject: {
                    onCreate: quickCreate.openCreateDialog,
                    onOpen: () => setPickerOpened(true),
                    disabled: !quickCreate.isAvailable || quickCreate.isCreating,
                    isCreating: quickCreate.isCreating,
                    suggestions,
                  },
                  onRequestMachineSetup,
                  locks: { project: isFork, baseBranch: isFork },
                })}
              </div>
            </RootComposeSecondaryContent>
          </AppNavigationHostProvider>
        </UrlOpenRoutingProvider>
      </PluginComposerHostProvider>
    </>
  );
}
