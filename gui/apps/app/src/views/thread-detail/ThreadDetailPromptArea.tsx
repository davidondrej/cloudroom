import { ThreadMachineStatus } from "@/components/promptbox/banner/ThreadMachineStatus";
import { COMPUTER } from "@cloudroom/domain";
import { macIsOff } from "@/cloud/cloud-mode";
import { canRecoverCloudSend } from "@/cloud/remote-cloud-send";
import { OtherMacUnavailableError, onMacConnectionChange, otherMacLostAt, viewingOtherMac } from "@/cloud/mac-connection";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { withDraftEdits } from "@/lib/draft-edits";
import { TeleportLocalNotice, TeleportNotice } from "@/components/thread/TeleportNotice";
import { TeleportCheckCard } from "@/components/thread/TeleportCheckCard";
import { FailedMessageNotice } from "@/components/promptbox/banner/FailedMessageNotice";
import { TryCloudCard } from "@/components/thread/TryCloudCard";
import { SitesCard } from "@/components/thread/SitesCard";
import { SkillSuggestionCard } from "@/components/thread/SkillSuggestionCard";
import { BuildNextCard } from "@/components/thread/BuildNextCard";
import { StarCard } from "@/components/StarPrompt";
import { RatingPill } from "@/components/thread/RatingPill";
import { DesktopUpdateCard } from "@/components/layout/DesktopUpdateBanner";
import { ProjectCopyNotice } from "@/components/thread/ProjectCopyNotice";
import { FixPrompt } from "@/components/ui/fix-prompt";
import { cloudThreadFixPrompt, plainError } from "@/lib/fix-prompts";
import { openUpgrade, splitUpgradeLink } from "@/lib/upgrade-prompt";
import { canTeleportLocalThread, canTeleportThread, CURSOR_ONE_WAY, oneWayToLocal, teleportLocalLabel } from "@/components/thread/ThreadActionsMenu";
import { MissingSessionNotice } from "@/components/MissingSessionNotice";
import { CloudMcpSignInNotice } from "@/components/CloudMcpSignIn";
import { openTeleportLogin } from "@/components/CodexConnectionPanel";
import {
  UncensoredGateDialog,
  useUncensoredSubmitGate,
} from "@/components/pickers/UncensoredGateDialog";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useIsMutating, useMutationState, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { CloudDiskNotice } from "@/components/CloudDiskNotice";
import { CloudRestoreNotice, ContinueFromCopyButton } from "@/components/CloudUsageLimitNotice";
import { VpsThreadNotice } from "@/components/VpsThreadNotice";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type { ThreadContextWindowActions } from "@/components/thread/timeline";
import {
  getFollowUpPromptPlaceholder,
  getCompactFollowUpPromptPlaceholder,
  getFollowUpPromptPlaceholderHint,
} from "@/components/promptbox/follow-up-placeholder";
import {
  reportPromptSuggestion,
  usePromptSuggestion,
  type PromptSuggestionAction,
} from "@/components/promptbox/usePromptSuggestion";
import { appToast } from "@/components/ui/app-toast";
import { DIRECTOR_TELEPORT_MESSAGE, PERSONAL_PROJECT_ID, asksForReview, cloudGitEnvironmentId, isBackgroundCommandTaskType, isMentionableHiddenThread } from "@cloudroom/domain";
import { invalidateEnvironmentWorkspaceStateQueries } from "@/hooks/cache-owners/environment-cache-effects";
import type {
  ReasoningLevel,
  PendingInteraction,
  PromptInput,
  ThreadQueuedMessage,
  ThreadPullRequest,
  ThreadTimelineActivePromptMode,
  ThreadTimelineGoal,
  ThreadTimelineModelFallback,
  ThreadTimelinePendingTodos,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import type {
  PullRequestMergeMethod,
  SendMessageRequest,
  ThreadTimelineResponse,
  TimelineWorkflowWorkRow,
  UpdateThreadRequest,
} from "@cloudroom/server-contract";
import type { ExperimentalComposerSubmitOptions } from "@cloudroom/plugin-sdk";
import type { ChildThreadPendingAttention } from "@/hooks/queries/child-thread-pending-interactions";
import { ThreadPendingInteractionBanner } from "@/components/thread/pending-interactions/ThreadPendingInteractionBanner";
import { isChatCardPluginInteraction } from "@/lib/plugins/resolvers";
import {
  type PluginComposerHost,
  useComposerHostDraftNotifier,
  usePublishPluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import {
  ThreadPromptContextBanner,
  type ContextBannerMergeBaseConfig,
  type ThreadPromptContextBannerExpandedSection,
  type ThreadPromptPullRequestSection,
} from "@/components/promptbox/banner/ThreadPromptContextBanner";
import { ThreadGoalCard } from "@/components/promptbox/banner/ThreadGoalCard";
import { ThreadTodoCard } from "@/components/promptbox/banner/ThreadTodoCard";
import { ThreadPromptModeCard } from "@/components/promptbox/banner/ThreadPromptModeCard";
import { ThreadWorkflowCard } from "@/components/promptbox/banner/ThreadWorkflowCard";
import { ThreadBackgroundCommandsCard } from "@/components/promptbox/banner/ThreadBackgroundCommandsCard";
import { ThreadModelFallbackCard } from "@/components/promptbox/banner/ThreadModelFallbackCard";
import { InlineMessageEditorFrame } from "@/components/promptbox/InlineMessageEditorFrame";
import { useTooBigFiles } from "@/components/promptbox/TooBigFiles";
import { ReviewOffer } from "@/components/promptbox/ReviewOffer";
import type { ModelReasoningPickerSelection } from "@/components/pickers/ModelReasoningPicker";
import type {
  WorkspaceChangedFileSelection,
  WorkspaceChangedFilesSection,
} from "@/components/workspace/workspace-change-summary";
import {
  QueuedMessagesList,
  QueuedMessagesPendingCard,
  type QueuedMessageInlineEditor,
} from "@/components/promptbox/banner/QueuedMessagesList";
import {
  ThreadEnvironmentSummary,
  ThreadHarnessSummary,
} from "@/components/promptbox/ThreadEnvironmentSummary";
import type { MachineLabelHost } from "@/components/machines/MachineLabel";
import type { MachineProviderPresentation } from "@/components/plugin/MachineProviderIcon";
import {
  formatWorkspaceCheckoutDisplay,
  type WorkspaceCheckoutDisplay,
} from "@/lib/display/workspaces";
import { CLOUDROOM_CLOUD_PRIMARY } from "@/lib/cloudroom-environment-label";
import { useComposerTextEffects } from "@/lib/composer/registry";
import { requestCloudThreadWake, useCloudThreadWake } from "@/hooks/useCloudThreadWake";
import { useOptionalPaneContext } from "./PaneContext";
import { useLatestRef } from "@/hooks/useLatestRef";
import { useThreadCreationOptions } from "@/hooks/useThreadCreationOptions";
import type { PromptVoiceTarget } from "@/hooks/useUnsentVoice";
import { resolveModelReasoningLevel } from "@/hooks/thread-creation-options/model-catalog-selection";
import { useProjectDisplayName } from "@/hooks/queries/sidebar-navigation-query";
import {
  useActiveComposerDraft,
  useComposerAttachmentUploads,
  useDraftAttachmentUploads,
  useComposerTypeahead,
  useInlineQueuedMessageEditing,
  useQueuedMessageActions,
  type InlineQueuedMessageEditState,
} from "@/components/thread/embedded-chat";
import {
  useCreateThreadQueuedMessage,
  useCancelThreadPlan,
  useClearThreadGoal,
  useSetThreadGoalStatus,
  useCompactThread,
  useStopThread,
} from "@/hooks/mutations/thread-runtime-mutations";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useFreshThread } from "@/hooks/useFreshThread";
import { holdPendingPromptMessage } from "@/hooks/usePromptDraftStorage";
import {
  useUnarchiveThread,
  useSaveThreadModel,
  useThreadSpeed,
  useUpdateThread,
} from "@/hooks/mutations/thread-state-mutations";
import {
  getLatestPendingInteraction,
  useThreadQueuedMessages,
  useThreadPromptHistory,
} from "@/hooks/queries/thread-queries";
import { useThreadDefaultExecutionOptions } from "@/hooks/queries/thread-default-execution-options-query";
import {
  getMutationErrorMessage,
  isDefiniteRejection,
  showMutationErrorToast,
} from "@/lib/display/errors";
import { promptHistoryEntriesToDrafts } from "@/lib/composer/inputs";
import { usePromptHistoryEnabled } from "@/hooks/usePromptHistoryEnabled";
import {
  emptyPromptDraftState,
  formatQueuedMessagePreview,
  promptDraftToInput,
  type PromptDraftAttachment,
  type PromptDraftState,
} from "@cloudroom/client-core";
import {
  FollowUpPromptBox,
  type FollowUpComposerProps,
  type FollowUpPromptBoxProps,
  type FollowUpSubmitMode,
} from "@/components/promptbox/FollowUpPromptBox";
import type { SendMessageMutationLike } from "./threadDetailMutationTypes";
import {
  buildAutoFollowUpRequest,
  buildCreateQueuedFollowUpRequest,
  buildFollowUpSubmitMode,
  buildFollowUpShortcutRequest,
  canSubmitFollowUpShortcut,
  resolveDefaultExecutionOptionsState,
  shouldQueueFollowUpMessage,
  type FollowUpExecutionSelection,
} from "@cloudroom/client-core";

const ignorePromptBannerFileClick = () => {};

export interface ThreadDetailSentMessageEdit {
  draft: PromptDraftState;
  hostElement: HTMLDivElement | null;
  isSubmitting: boolean;
  operationId: string;
  onCancel: () => void;
  onSubmit: (target: {
    execution: FollowUpExecutionSelection;
    input: PromptInput[];
  }) => void;
  updateDraft: (
    update: (current: PromptDraftState) => PromptDraftState,
  ) => void;
}

const THREAD_DETAIL_COMPOSER_TEXTAREA_ID = "thread-detail-follow-up-composer";
// A sandbox going to sleep ends its stream, and network blips drop it too. Real app logs show nearly all of these
// clear within seconds, so the Reconnecting pill waits 15 s and only shows for a connection that stays lost.
const CLOUD_RECONNECTING_GRACE_MS = 15_000;
const EMPTY_QUEUED_MESSAGES: readonly ThreadQueuedMessage[] = [];

async function withCloudroomRequestId(
  threadId: string,
  request: Parameters<typeof createCloudroomRequestId>[1],
  run: (
    created: Awaited<ReturnType<typeof createCloudroomRequestId>>,
  ) => Promise<void>,
): Promise<void> {
  const created = await createCloudroomRequestId(threadId, request);
  try {
    await run(created);
  } finally {
    created.release();
  }
}

interface ThreadDetailPromptAreaProps {
  activeBackgroundAgentCount: number;
  canUseGitUi: boolean;
  contextWindowUsage?: ThreadTimelineResponse["contextWindowUsage"];
  environmentCheckout?: WorkspaceCheckoutDisplay;
  environmentCompactLabel?: string;
  environmentGoneStatus: "destroyed" | null;
  environmentHostId?: string;
  environmentHost?: MachineLabelHost;
  environmentMachineProvider?: MachineProviderPresentation | null;
  environmentIcon?: IconName;
  environmentLabel?: string;
  environmentProviderName?: string;
  onCreateNewThreadInEnvironment?: () => void;
  onPullRequestDraft?: () => void;
  onPullRequestMerge?: (method: PullRequestMergeMethod) => void;
  onPullRequestReady?: () => void;
  onDismissPullRequest?: () => void;
  pullRequestMergeMethod: PullRequestMergeMethod;
  isEnvironmentActionPending: boolean;
  pendingInteractions: readonly PendingInteraction[];
  pendingInteractionsInitialLoading: boolean;
  providerAuthFailed?: boolean;
  sessionMissing?: boolean;
  queuedMessageCount: number;
  onChangedFileClick: (selection: WorkspaceChangedFileSelection) => void;
  projectId: string;
  resolveMentionLink: PromptMentionLinkResolver;
  workspaceChangedFilesSection: WorkspaceChangedFilesSection | null;
  workspaceStatusPending: boolean;
  contextBannerMergeBase: ContextBannerMergeBaseConfig | null;
  pendingTodos: ThreadTimelinePendingTodos | null;
  activePromptMode: ThreadTimelineActivePromptMode | null;
  goal: ThreadTimelineGoal | null;
  modelFallback: ThreadTimelineModelFallback | null;
  activeWorkflows: TimelineWorkflowWorkRow[];
  activeBackgroundCommands: TimelineWorkflowWorkRow[];
  childPendingInteractions: readonly ChildThreadPendingAttention[];
  pullRequest: ThreadPullRequest | null;
  sendMessage: SendMessageMutationLike;
  sentMessageEdit?: ThreadDetailSentMessageEdit;
  steerActiveThreadOnEnter: boolean;
  composerFocusRequestNonce: number;
  promptSuggestionTurnKey?: string | number | null;
  thread: ThreadWithRuntime;
}

interface InlineDraftComposerOptions {
  attachments: FollowUpPromptBoxProps["attachments"];
  canModifierSubmit: boolean;
  compactPromptPlaceholder: string;
  composerId: string;
  draft: PromptDraftState;
  editFocusNonce: number;
  execution: FollowUpPromptBoxProps["execution"];
  executionReadOnly?: boolean;
  focusSessionKey: string | number;
  historyResetKey: string;
  isSubmitting: boolean;
  onChangeMessage: FollowUpComposerProps["onChangeMessage"];
  onEscape?: FollowUpComposerProps["onEscape"];
  onSelectHistoryEntry: (draft: PromptDraftState) => void;
  permission: FollowUpPromptBoxProps["permission"];
  pluginComposerHost: PluginComposerHost;
  promptActions: FollowUpPromptBoxProps["promptActions"];
  promptPlaceholder: string;
  submit: () => void;
  submitMode: FollowUpSubmitMode;
  submitTitle?: string;
  suppressPluginComposerCustomizations?: boolean;
  textEffects: FollowUpPromptBoxProps["textEffects"];
  threadRuntimeDisplayStatus: FollowUpComposerProps["threadRuntimeDisplayStatus"];
  typeahead: FollowUpPromptBoxProps["typeahead"];
  voiceTarget: PromptVoiceTarget;
  collapseResetKey: string;
}

function buildInlineDraftComposer(options: InlineDraftComposerOptions) {
  return (
    <PromptDraftContextsContext.Provider value={options.draft.contexts}>
      <FollowUpPromptBox
        id={options.composerId}
        attachments={options.attachments}
        stack={null}
        composer={{
          history: {
            currentDraft: options.draft,
            entries: [],
            onSelectEntry: options.onSelectHistoryEntry,
            resetKey: options.historyResetKey,
          },
          isFollowUpSubmitting: options.isSubmitting,
          message: options.draft.text,
          mentionRanges: options.draft.mentions,
          onChangeMessage: options.onChangeMessage,
          onModifierSubmit: options.submit,
          onSubmit: options.submit,
          onEscape: options.onEscape,
          submitTitle: options.submitTitle,
          compactPromptPlaceholder: options.compactPromptPlaceholder,
          promptPlaceholder: options.promptPlaceholder,
          canModifierSubmit: options.canModifierSubmit,
          steerActiveThreadOnEnter: false,
          submitMode: options.submitMode,
          threadRuntimeDisplayStatus: options.threadRuntimeDisplayStatus,
          voiceTarget: options.voiceTarget,
        }}
        pluginComposerHost={options.pluginComposerHost}
        pluginComposerScope={options.pluginComposerHost.scope}
        suppressPluginComposerCustomizations={
          options.suppressPluginComposerCustomizations
        }
        textEffects={options.textEffects}
        environmentSummary={null}
        contextWindowUsage={null}
        execution={options.execution}
        executionReadOnly={options.executionReadOnly ?? true}
        permission={options.permission}
        permissionReadOnly
        permissionInToolbar
        typeahead={options.typeahead}
        promptActions={options.promptActions}
        collapseResetKey={options.collapseResetKey}
        focusEndKey={`${options.focusSessionKey}:${options.editFocusNonce}`}
        isPrimaryComposer={false}
        showScrollToBottomButton={false}
      />
    </PromptDraftContextsContext.Provider>
  );
}

type InlineQueuedMessageEditSession = Pick<
  InlineQueuedMessageEditState,
  "editSessionId" | "queuedMessageId"
>;

function isInlineQueuedMessageEditSession(
  current: InlineQueuedMessageEditState | null,
  session: InlineQueuedMessageEditSession,
): current is InlineQueuedMessageEditState {
  return (
    current?.editSessionId === session.editSessionId &&
    current.queuedMessageId === session.queuedMessageId
  );
}

const ENDED_EDIT_SESSION_DRAFT = emptyPromptDraftState();

function readInlineQueuedMessageDraft(
  editStateRef: RefObject<InlineQueuedMessageEditState | null>,
  session: InlineQueuedMessageEditSession,
  fallback: PromptDraftState,
): PromptDraftState {
  const current = editStateRef.current;
  return isInlineQueuedMessageEditSession(current, session)
    ? current.draft
    : fallback;
}

function writeInlineQueuedMessageDraft(
  editStateRef: RefObject<InlineQueuedMessageEditState | null>,
  session: InlineQueuedMessageEditSession,
  draft: PromptDraftState,
  commit: (next: InlineQueuedMessageEditState) => void,
): void {
  const current = editStateRef.current;
  if (isInlineQueuedMessageEditSession(current, session)) {
    commit({ ...current, draft });
  }
}

function readSentMessageEditDraft(
  sentMessageEditRef: RefObject<ThreadDetailSentMessageEdit | undefined>,
  operationId: string,
  fallback: PromptDraftState,
): PromptDraftState {
  const current = sentMessageEditRef.current;
  return current?.operationId === operationId ? current.draft : fallback;
}

function writeSentMessageEditDraft(
  sentMessageEditRef: RefObject<ThreadDetailSentMessageEdit | undefined>,
  operationId: string,
  nextDraft: PromptDraftState,
): void {
  const current = sentMessageEditRef.current;
  if (current?.operationId === operationId) {
    current.updateDraft(() => nextDraft);
  }
}

async function runWhileFollowUpShortcutSending(
  setSending: (sending: boolean) => void,
  task: () => Promise<void>,
): Promise<void> {
  setSending(true);
  try {
    await task();
  } finally {
    setSending(false);
  }
}

import { showCloudSignIn, useCloudLocked } from "@/hooks/useCloudLocked";
import { useLocalThreadAuthGate } from "@/components/promptbox/banner/CloudClaudeStrip";
import { useCloudroomThread, useSetCloudReasoning, useCloudroomThreadWorkspace, useCloudroomConnection, useRetryCloudStart, useTeleportThread, useTeleportLocal, useTeleportDirection, createCloudroomRequestId, clearCloudroomRequestId, cloudReasoningLevels, resolveCloudFollowUpReasoningOptions, cloudOpenCodeCatalog, partitionCloudOpenCodeModelOptions, cloudServiceTierSupported, cloudUltraFastSupported, cloudFeatureSupported, cloudCanRunHarness, cloudHarness, canCloudChangeModelInSession } from "@/hooks/queries/cloudroom-queries";
import { reasoningLevelSchema, reconcileReasoningLevel } from "@cloudroom/domain";
import { useCopyCommand } from "@/hooks/useCopyCommand";
import { PromptDraftContextsContext } from "@/components/promptbox/editor/prompt-context-chip";

export function ThreadDetailPromptArea({
  activeBackgroundAgentCount,
  canUseGitUi,
  contextWindowUsage,
  environmentCheckout,
  environmentCompactLabel,
  environmentGoneStatus,
  environmentHostId,
  environmentHost,
  environmentMachineProvider,
  environmentIcon,
  environmentLabel,
  environmentProviderName,
  onCreateNewThreadInEnvironment,
  onPullRequestDraft,
  onPullRequestMerge,
  onPullRequestReady,
  onDismissPullRequest,
  pullRequestMergeMethod,
  isEnvironmentActionPending,
  pendingInteractions,
  pendingInteractionsInitialLoading,
  providerAuthFailed = false,
  sessionMissing = false,
  queuedMessageCount,
  onChangedFileClick,
  projectId,
  resolveMentionLink,
  workspaceChangedFilesSection,
  workspaceStatusPending,
  contextBannerMergeBase,
  pendingTodos,
  activePromptMode,
  goal,
  modelFallback,
  activeWorkflows,
  activeBackgroundCommands,
  childPendingInteractions,
  pullRequest,
  sendMessage,
  sentMessageEdit,
  steerActiveThreadOnEnter,
  composerFocusRequestNonce,
  promptSuggestionTurnKey,
  thread,
}: ThreadDetailPromptAreaProps) {
  const paneContext = useOptionalPaneContext();
  const isPaneVisible = !(paneContext?.isHidden ?? false);
  const isPaneFocused = paneContext?.isFocused ?? true;
  const isCloud = thread.executionTarget === "cloud";
  // Background commands show as bubbles in the chat; this card keeps only background agents.
  const backgroundAgents = useMemo(
    () =>
      activeBackgroundCommands.filter(
        (row) => !isBackgroundCommandTaskType(row.taskType),
      ),
    [activeBackgroundCommands],
  );
  const teleporting = Boolean(thread.teleport && !["complete", "cancelled"].includes(thread.teleport.phase));
  const transferredChild = Boolean(thread.teleport?.phase === "complete" && thread.teleport.owner !== thread.id);
  const remoteMac = viewingOtherMac();
  const macLostAt = useSyncExternalStore(onMacConnectionChange, otherMacLostAt, () => null);
  const cloudState = useCloudroomThread(thread.id, isCloud && isPaneVisible);
  const onVps = isCloud && cloudState.data?.vps === true;
  const cloudPlace = onVps ? "VPS" : CLOUDROOM_CLOUD_PRIMARY;
  const teleport = useTeleportThread(thread.id);
  const isDirectorThread = isMentionableHiddenThread(thread);
  const canTeleport = canTeleportThread(thread);
  const cloudLocked = useCloudLocked();
  const startTeleport = useCallback(() => cloudLocked ? showCloudSignIn() : teleport.mutate("start"), [cloudLocked, teleport]);
  const teleportLocal = useTeleportLocal(thread.id);
  const movingToLocal = useTeleportDirection(thread) === "local";
  const canTeleportLocal = canTeleportLocalThread(thread) && !movingToLocal;
  const toLocalLabel = teleportLocalLabel(thread);
  const toLocalOneWay = oneWayToLocal(thread);
  // Moving either way keeps the composer and its unsent draft; sending waits until the move ends (#2575).
  const moving = teleporting || movingToLocal;
  const startTeleportLocal = useCallback(() => teleportLocal.mutate(), [teleportLocal]);
  const claudeThread = thread.providerId === "claude-code";
  // Cloud login prompts render inline in the timeline (CloudLoginRow / PendingClaudeSignInRow), never as a card or modal.
  const loginRow = isCloud && cloudState.data?.authRequired === true;
  useEffect(() => { if (teleport.error) openTeleportLogin(teleport.error, thread.providerId); }, [teleport.error, thread.providerId]);
  const cloudWorkspace = useCloudroomThreadWorkspace(
    thread.id,
    isCloud && isPaneVisible && Boolean(cloudState.data?.sessionId),
  );
  const cloudCheckout = useMemo(() => {
    // Hide the chip until the branch is known; after a failed refresh keep the last one, marked stale.
    const workspace = cloudWorkspace.data;
    if (!workspace) return undefined;
    const display = workspace.branch
      ? formatWorkspaceCheckoutDisplay({
          checkout: workspace.head
            ? { kind: "branch", branchName: workspace.branch, headSha: workspace.head }
            : { kind: "unborn", branchName: workspace.branch },
        })
      : workspace.head
        ? formatWorkspaceCheckoutDisplay({ checkout: { kind: "detached", headSha: workspace.head } })
        : {
            ...formatWorkspaceCheckoutDisplay({
              checkout: { kind: "unknown", reason: "No Git branch information is available for this cloud folder." },
            }),
            label: "No Git repository",
          };
    return cloudWorkspace.isError
      ? { ...display, stale: true, title: `${display.title} (last known, cloud not reachable right now)` }
      : display;
  }, [cloudWorkspace.data, cloudWorkspace.isError]);
  const cloudConnection = useCloudroomConnection();
  const setCloudReasoning = useSetCloudReasoning(thread.id);
  const { mutate: updateExecution } = useUpdateThread({
    threadId: thread.id,
    errorMessage: "Failed to save thread execution settings.",
  });
  // The model or agent being switched to: shown and sent at once while the switch finishes in the background.
  // Read from the shared mutation cache, so a reopened thread still sees a switch started before.
  const pendingSwitchEntry = useMutationState({
    filters: { mutationKey: ["thread-update", thread.id], exact: true, status: "pending" },
    select: (mutation) => ({
      variables: mutation.state.variables as UpdateThreadRequest | undefined,
      submittedAt: mutation.state.submittedAt,
    }),
  }).filter((entry) => typeof entry.variables?.model === "string").at(-1);
  const pendingSwitch = pendingSwitchEntry?.variables;
  const saveReasoning = useUpdateThread({
    threadId: thread.id,
    errorMessage: "Failed to save thread execution settings.",
    reasoning: true,
  });
  const isExecutionUpdatePending =
    useIsMutating({ mutationKey: ["thread-update", thread.id] }) > 0;
  const isThreadBusyForSwitch =
    thread.status !== "idle" && thread.status !== "error";
  const canQueueCloudModelChange = canCloudChangeModelInSession(
    cloudConnection.data,
    thread.providerId,
    cloudState.data?.sessionId,
  );
  const macOff = macIsOff();
  const providerSwitchDisabledReason = isThreadBusyForSwitch
    ? "Wait until the agent finishes to switch agents."
    : macOff
      ? `Open Cloudroom on your ${COMPUTER} to switch agents.`
      : undefined;
  const modelSwitchDisabledReason =
    isThreadBusyForSwitch && isCloud && !canQueueCloudModelChange
      ? "Wait until the agent finishes to switch models."
      : macOff && thread.providerId !== "claude-code"
        ? `Open Cloudroom on your ${COMPUTER} to switch models for this agent.`
        : undefined;
  const isCloudSessionModelSwitchPending =
    isCloud &&
    Boolean(cloudState.data?.sessionId) &&
    pendingSwitch?.model !== undefined &&
    pendingSwitch.model !== cloudState.data?.model &&
    !canQueueCloudModelChange;
  const isHarnessSwitchPending =
    (pendingSwitch?.providerId !== undefined &&
      pendingSwitch.providerId !== thread.providerId) ||
    isCloudSessionModelSwitchPending;
  const pendingCloudReasoning = setCloudReasoning.isPending ? setCloudReasoning.variables : undefined;
  const cloudReasoning =
    pendingCloudReasoning !== undefined &&
    (setCloudReasoning.submittedAt ?? 0) >= (pendingSwitchEntry?.submittedAt ?? 0)
      ? pendingCloudReasoning
      : (pendingSwitch?.reasoningLevel ?? pendingCloudReasoning ?? cloudState.data?.reasoning ?? "medium");
  const cloudModel = pendingSwitch?.model ?? cloudState.data?.model;
  const retryCloudStart = useRetryCloudStart(thread.id);
  const defaultExecutionOptionsQuery = useThreadDefaultExecutionOptions(
    thread.id,
    {
      enabled: isPaneVisible && !isCloud,
    },
  );
  const defaultExecutionOptions = isCloud && cloudState.data
    ? { providerId: thread.providerId, model: cloudState.data.model, reasoningLevel: cloudState.data.reasoning, permissionMode: "full" as const, serviceTier: cloudState.data.serviceTier }
    : defaultExecutionOptionsQuery.data;
  const verifiedDefaultExecutionOptions =
    !isCloud && defaultExecutionOptionsQuery.isPlaceholderData
      ? undefined
      : defaultExecutionOptions;
  const hasResolvedDefaultExecutionOptions =
    verifiedDefaultExecutionOptions !== undefined;
  const hasConcreteDefaultExecutionOptions =
    verifiedDefaultExecutionOptions !== undefined &&
    verifiedDefaultExecutionOptions !== null;
  const defaultExecutionOptionsState = resolveDefaultExecutionOptionsState({
    hasConcreteDefaultExecutionOptions,
    hasResolvedDefaultExecutionOptions,
    isError: defaultExecutionOptionsQuery.isError,
  });
  const isDefaultExecutionOptionsLoading =
    defaultExecutionOptionsState === "loading";
  const queuedMessagesQuery = useThreadQueuedMessages(thread.id, {
    enabled: isPaneVisible,
  });
  const queuedMessages = queuedMessagesQuery.data ?? EMPTY_QUEUED_MESSAGES;
  const queuedMessagesPending =
    queuedMessagesQuery.data === undefined && queuedMessageCount > 0;
  const queuedMessagesRef =
    useLatestRef<readonly ThreadQueuedMessage[]>(queuedMessages);
  const [bottomPluginFocusNonce, setBottomPluginFocusNonce] = useState(0);
  const [editFocusNonce, setEditFocusNonce] = useState(0);
  const [dismissedCloudStatus, setDismissedCloudStatus] = useState<string | null>(null);
  const focusBottomPluginComposer = useCallback(() => {
    setBottomPluginFocusNonce((nonce) => nonce + 1);
  }, []);
  const focusInlinePluginComposer = useCallback(() => {
    setEditFocusNonce((nonce) => nonce + 1);
  }, []);
  const sentMessageEditRef = useLatestRef(sentMessageEdit);
  const clearInlineAttachmentErrorRef = useRef<() => void>(() => {});
  const {
    inlineEditingQueuedMessage,
    inlineEditingQueuedMessageRef,
    commitInlineQueuedMessage,
    dismissInlineQueuedMessageEditor,
    beginEditQueuedMessage,
    queuedMessageDraftSession,
  } = useInlineQueuedMessageEditing({
    ownerThreadId: thread.id,
    queuedMessages,
    onBeginEdit: () => {
      clearInlineAttachmentErrorRef.current();
      setEditFocusNonce((nonce) => nonce + 1);
    },
  });
  const inlineDraftSession = queuedMessageDraftSession;
  const inlineDraftSessionRef = useLatestRef(inlineDraftSession);
  const promptHistoryEnabled = usePromptHistoryEnabled();
  const { data: promptHistoryEntries = [] } = useThreadPromptHistory(
    thread.id,
    {
      enabled: isPaneVisible && promptHistoryEnabled,
    },
  );
  const createQueuedMessage = useCreateThreadQueuedMessage();
  const stopThread = useStopThread();
  const cancelThreadPlan = useCancelThreadPlan();
  const clearThreadGoal = useClearThreadGoal();
  const setThreadGoalStatus = useSetThreadGoalStatus();
  const unarchiveThread = useUnarchiveThread();
  const projectName = useProjectDisplayName(
    thread.projectId === PERSONAL_PROJECT_ID ? undefined : thread.projectId,
  );
  const {
    promptDraft,
    currentPromptDraft,
    currentPromptDraftInput,
    activeComposerDraft,
    activeComposerDraftInput,
    setActiveComposerDraft,
    handleChangeMessage: handleComposerMessageChange,
    removeActiveComposerAttachment,
  } = useActiveComposerDraft({
    draftScope: {
      kind: "thread",
      projectId,
      threadId: thread.id,
    },
    inlineDraft: inlineEditingQueuedMessage?.draft ?? null,
    inlineSessionRef: inlineDraftSessionRef,
  });
  const subscribeInlineQueuedDraft = useComposerHostDraftNotifier(
    inlineEditingQueuedMessage?.draft ?? null,
  );
  const subscribeSentMessageEditDraft = useComposerHostDraftNotifier(
    sentMessageEdit?.draft ?? null,
  );
  const updateSentMessageEditDraft = sentMessageEdit?.updateDraft;
  const addSentMessageEditAttachment = useCallback(
    (attachment: PromptDraftAttachment) => {
      updateSentMessageEditDraft?.((current) =>
        current.attachments.some(
          (existing) => existing.path === attachment.path,
        )
          ? current
          : {
              ...current,
              attachments: [...current.attachments, attachment],
            },
      );
    },
    [updateSentMessageEditDraft],
  );
  const tooBigFiles = useTooBigFiles({
    draft: promptDraft.storageKey,
    projectId,
    agent: thread.providerId,
    cloud: isCloud && !onVps,
    add: promptDraft.addAttachment,
  });
  const {
    bottomAttachmentFailures,
    dismissBottomAttachmentFailures,
    handleAttachBottomFiles,
    isAttachingBottomFiles,
    inlineAttachmentFailures,
    dismissInlineAttachmentFailures,
    handleAttachInlineFiles,
    isAttachingInlineFiles,
  } = useComposerAttachmentUploads({
    projectId,
    addDraftAttachment: promptDraft.addAttachment,
    tooBigFiles,
    inlineEditSessionId: inlineDraftSession?.editSessionId ?? null,
    inlineSessionRef: inlineDraftSessionRef,
  });
  const {
    attachmentFailures: sentMessageAttachmentFailures,
    dismissAttachmentFailures: dismissSentMessageAttachmentFailures,
    handleAttachFiles: handleAttachSentMessageFiles,
    isAttachingFiles: isAttachingSentMessageFiles,
  } = useDraftAttachmentUploads({
    projectId,
    target: sentMessageEdit
      ? {
          key: sentMessageEdit.operationId,
          addAttachment: addSentMessageEditAttachment,
        }
      : null,
  });
  useLayoutEffect(() => {
    clearInlineAttachmentErrorRef.current = () =>
      dismissInlineAttachmentFailures();
  }, [dismissInlineAttachmentFailures]);
  const promptTextEffects = useComposerTextEffects(promptDraft.storageKey);
  const queuedComposerTextEffects = useComposerTextEffects(
    inlineEditingQueuedMessage
      ? `queued-message:${thread.id}:${inlineEditingQueuedMessage.queuedMessageId}:${inlineEditingQueuedMessage.editSessionId}`
      : null,
  );
  const sentMessageComposerTextEffects = useComposerTextEffects(
    sentMessageEdit
      ? `sent-message:${thread.id}:${sentMessageEdit.operationId}`
      : null,
  );
  const [expandedBannerSection, setExpandedBannerSection] =
    useState<ThreadPromptContextBannerExpandedSection | null>(null);
  const [isGoalExpanded, setIsGoalExpanded] = useState(false);
  const [isTodoExpanded, setIsTodoExpanded] = useState(false);
  const [isPromptModeExpanded, setIsPromptModeExpanded] = useState(false);
  const [expandedWorkflowIds, setExpandedWorkflowIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const toggleWorkflowExpanded = useCallback((workflowId: string) => {
    setExpandedWorkflowIds((current) => {
      const next = new Set(current);
      if (!next.delete(workflowId)) {
        next.add(workflowId);
      }
      return next;
    });
  }, []);
  const [isBackgroundCommandsExpanded, setIsBackgroundCommandsExpanded] =
    useState(false);
  const [isFollowUpShortcutSending, setIsFollowUpShortcutSending] =
    useState(false);
  const promptHistoryDrafts = useMemo(
    () => promptHistoryEntriesToDrafts(promptHistoryEntries),
    [promptHistoryEntries],
  );
  const {
    executionOptionsRouting,
    selectedProviderId,
    setProviderModelReasoning,
    providers,
    providerOptions,
    hasMultipleProviders,
    selectedProviderComposerActions,
    selectedModel,
    setSelectedModel,
    reasoningLevel,
    permissionMode,
    setPermissionMode,
    activeModel,
    modelOptions,
    moreModelOptions,
    modelCatalogIsVerified,
    isLoadingModels,
    modelLoadFailed,
    modelLoadError,
    reasoningOptions,
    permissionModeOptions,
    supportsPermissionModeSelection,
    supportsServiceTier,
    supportsUltraFast,
    serviceTierSupportByProvider,
    serviceTierFastLabel,
    executionInputSources,
  } = useThreadCreationOptions({
    cloud: isCloud,
    enabled: isPaneVisible && thread.archivedAt === null,
    environmentId: thread.environmentId ?? undefined,
    environmentHostId,
    scope: "component-local",
    resetKey: thread.id,
    initialProviderId: thread.providerId,
    initialModel:
      modelFallback?.fallbackModel ?? defaultExecutionOptions?.model,
    initialServiceTier: defaultExecutionOptions?.serviceTier,
    initialReasoningLevel: defaultExecutionOptions?.reasoningLevel,
    initialPermissionMode: defaultExecutionOptions?.permissionMode,
    initialEnvironmentSelectionValue: thread.environmentId ?? undefined,
  });
  const [selectedServiceTier, setServiceTier] = useThreadSpeed(thread.id, defaultExecutionOptions?.serviceTier);
  const activeModelName = activeModel?.model;
  const cloudStateModel = cloudState.data?.model;
  const cloudFollowUpReasoningOptions = useMemo(
    () =>
      resolveCloudFollowUpReasoningOptions({
        status: cloudConnection.data,
        harness: thread.providerId,
        model: cloudStateModel,
        current: cloudReasoning,
        localOptions: activeModelName === cloudStateModel ? reasoningOptions : [],
      }),
    [activeModelName, cloudConnection.data, cloudReasoning, cloudStateModel, reasoningOptions, thread.providerId],
  );
  const cloudFastSupported = isCloud && cloudServiceTierSupported(cloudConnection.data, pendingSwitch?.providerId ?? thread.providerId);
  // Cloud runs Ultra Fast only when its Core lists it for the model; otherwise the turn runs at standard speed.
  const ultraFast = supportsUltraFast && (!isCloud || cloudUltraFastSupported(cloudConnection.data, pendingSwitch?.providerId ?? thread.providerId, cloudModel));
  const serviceTier = selectedServiceTier === "ultrafast" && !ultraFast ? "default" : selectedServiceTier;
  const cloudProviderOptions = useMemo(() => providerOptions.filter((option) => cloudCanRunHarness(option.value)), [providerOptions]);
  const cloudSteerSupported = isCloud && cloudFeatureSupported(cloudConnection.data, thread.providerId, "steer");
  const fallbackIdentity = modelFallback
    ? `${thread.id}:${modelFallback.sourceSeq}`
    : null;
  const [overriddenFallbackIdentity, setOverriddenFallbackIdentity] = useState<
    string | null
  >(null);
  const isFallbackModelActive =
    selectedProviderId === thread.providerId &&
    modelFallback !== null &&
    overriddenFallbackIdentity !== fallbackIdentity;
  const effectiveSelectedModel =
    pendingSwitch?.model ??
    (isFallbackModelActive ? modelFallback.fallbackModel : selectedModel);
  const followUpReasoningLevel = isCloud
    ? cloudReasoning
    : pendingSwitch?.reasoningLevel ?? resolveModelReasoningLevel(
        activeModel,
        (saveReasoning.isPending
          ? saveReasoning.variables?.reasoningLevel
          : undefined) ??
          defaultExecutionOptions?.reasoningLevel ??
          reasoningLevel,
      );
  const handleReasoningChange = useCallback(
    (level: ReasoningLevel) => {
      if (isCloud) {
        setCloudReasoning.mutate(level);
        return;
      }
      saveReasoning.mutate({
        id: thread.id,
        reasoningLevel: level,
      });
    },
    [setCloudReasoning, saveReasoning, thread.id, isCloud],
  );
  const handleModelChange = useCallback(
    (model: string) => {
      if (fallbackIdentity !== null) {
        setOverriddenFallbackIdentity(fallbackIdentity);
      }
      setSelectedModel(model);
    },
    [fallbackIdentity, setSelectedModel],
  );
  const queryClient = useQueryClient();
  const { save: saveModel } = useSaveThreadModel(thread.id, handleModelChange);
  const pickLocalModel = useCallback((model: string) => {
    void saveModel(model).catch(() => {});
  }, [saveModel]);
  const selectShortcut = useCallback(({ providerId, model }: { providerId: string; model: string }) =>
    saveModel(model, providerId), [saveModel]);
  const shortcutHarness = isCloud && cloudState.data?.sessionId ? cloudHarness(cloudConnection.data, thread.providerId) : undefined;
  // Another harness, or any model change in Cloud, switches this thread in place (ADR 0211).
  const handleSelectModel = useCallback(
    (selection: { providerId: string; model: string } & Partial<ModelReasoningPickerSelection>) => {
      if (selection.providerId === thread.providerId) {
        if (!isCloud) {
          pickLocalModel(selection.model);
          return;
        }
        if (selection.model === cloudState.data?.model) return;
      }
      const cloudBaseLevel = selection.reasoningLevel ?? followUpReasoningLevel;
      const fallbackLevel =
        selection.reasoningLevel ??
        selection.previewReasoningLevel ??
        followUpReasoningLevel;
      const cloudLevels = isCloud ? cloudReasoningLevels(cloudConnection.data, selection.providerId, selection.model) : [];
      const supported = reasoningLevelSchema.options.filter((option) => cloudLevels.includes(option));
      const optimisticLevel = isCloud
        ? supported.length > 0
          ? reconcileReasoningLevel(cloudBaseLevel, supported)
          : fallbackLevel
        : fallbackLevel;
      const next = {
        providerId: selection.providerId,
        model: selection.model,
        reasoningLevel: optimisticLevel,
      };
      const payload = {
        id: thread.id,
        providerId: selection.providerId,
        model: selection.model,
        ...(isCloud
          ? {
              reasoningLevel:
                selection.reasoningLevel === null ? null : optimisticLevel,
            }
          : selection.reasoningLevel !== undefined
            ? { reasoningLevel: selection.reasoningLevel }
            : {}),
      };
      const previous = { providerId: thread.providerId, model: effectiveSelectedModel, reasoningLevel: followUpReasoningLevel };
      // Show the pick at once; the composer stays open and sends wait for the switch (waitForThreadExecutionSave).
      setProviderModelReasoning(next);
      updateExecution(
        payload,
        {
          onSuccess: () => {
            if (fallbackIdentity !== null) setOverriddenFallbackIdentity(fallbackIdentity);
            void queryClient.invalidateQueries({ queryKey: ["cloudroom-thread", thread.id] });
          },
          onError: () => setProviderModelReasoning(previous),
        },
      );
    },
    [cloudConnection.data, cloudState.data?.model, effectiveSelectedModel, fallbackIdentity, followUpReasoningLevel, pickLocalModel, isCloud, queryClient, setProviderModelReasoning, thread.id, thread.providerId, updateExecution],
  );
  const { typeaheadConfig, promptActions } = useComposerTypeahead({
    projectId: thread.projectId,
    mentionsProjectId: projectId,
    providerId: selectedProviderId,
    commandScope: isDirectorThread ? "director" : "thread",
    environmentId: thread.environmentId,
    currentThreadId: thread.id,
    selectedProviderComposerActions,
    resolveMentionLink,
  });
  const {
    typeaheadConfig: inlineTypeaheadConfig,
    promptActions: inlinePromptActions,
  } = useComposerTypeahead({
    projectId: thread.projectId,
    commandScope: isDirectorThread ? "director" : "thread",
    mentionsProjectId: projectId,
    providerId: thread.providerId,
    environmentId: thread.environmentId,
    currentThreadId: thread.id,
    selectedProviderComposerActions: providers.find(
      (provider) => provider.id === thread.providerId,
    )?.composerActions,
    resolveMentionLink,
  });
  const runtimeDisplayStatus = thread.runtime.displayStatus;
  const shouldSteerWhenReady =
    runtimeDisplayStatus === "provisioning" ||
    runtimeDisplayStatus === "starting";
  const isStopRequested =
    thread.status === "stopping" ||
    (stopThread.isPending && stopThread.variables === thread.id);
  const activePendingInteraction =
    getLatestPendingInteraction(pendingInteractions);
  const hasPendingInteraction = activePendingInteraction !== null;
  const shouldHideComposer =
    environmentGoneStatus !== null || thread.archivedAt !== null;
  const {
    processingQueuedMessage: displayedProcessingQueuedMessage,
    queuedMessageActionPending,
    isUpdateQueuedMessagePending,
    sendQueuedMessageById,
    handleSaveInlineQueuedMessage,
    handleDeleteQueuedMessage,
    handleReorderQueuedMessage,
  } = useQueuedMessageActions({
    threadId: thread.id,
    queuedMessages,
    sendProcessingPersistence: "until-left-queue",
    onSendSuccess: () => dismissInlineAttachmentFailures(),
    onSaveSuccess: () => dismissInlineAttachmentFailures(),
    inlineEditingQueuedMessage,
    dismissInlineQueuedMessageEditor,
    activeComposerDraftInput,
  });
  const isQueueMutationPending =
    createQueuedMessage.isPending ||
    queuedMessageActionPending ||
    isFollowUpShortcutSending;
  const isFollowUpSubmitting =
    sendMessage.isPending ||
    createQueuedMessage.isPending ||
    isFollowUpShortcutSending;
  // Sends clear the draft synchronously and serialize per thread, so waiting on a switch never locks the composer.
  const isComposerSubmitting = moving || isFollowUpShortcutSending;
  const handleStopThread = useCallback(() => {
    stopThread.mutate(thread.id);
  }, [stopThread, thread.id]);
  const handleCancelPlan = useCallback(() => {
    cancelThreadPlan.mutate(thread.id);
  }, [cancelThreadPlan, thread.id]);
  const handleClearGoal = useCallback(() => {
    clearThreadGoal.mutate(thread.id);
  }, [clearThreadGoal, thread.id]);
  const handleSetGoalStatus = useCallback(
    (status: "active" | "paused") => {
      setThreadGoalStatus.mutate({ threadId: thread.id, status });
    },
    [setThreadGoalStatus, thread.id],
  );
  const submitMode = useMemo<FollowUpSubmitMode>(() => {
    return buildFollowUpSubmitMode({
      hasPendingInteraction,
      isDefaultExecutionOptionsLoading,
      isPendingInteractionsInitialLoading: pendingInteractionsInitialLoading,
      isStopRequested,
      onStop: handleStopThread,
      runtimeDisplayStatus,
    });
  }, [
    handleStopThread,
    hasPendingInteraction,
    isDefaultExecutionOptionsLoading,
    pendingInteractionsInitialLoading,
    isStopRequested,
    runtimeDisplayStatus,
  ]);
  const placeholderStatus = isStopRequested
    ? "stopping"
    : providerAuthFailed && runtimeDisplayStatus === "error"
      ? "idle"
      : runtimeDisplayStatus;
  const promptPlaceholder = getFollowUpPromptPlaceholder(placeholderStatus);
  const compactPromptPlaceholder =
    getCompactFollowUpPromptPlaceholder(placeholderStatus);
  const promptPlaceholderHint =
    getFollowUpPromptPlaceholderHint(placeholderStatus);
  const submitProgrammaticallyRef = useRef<
    (
      options: ExperimentalComposerSubmitOptions,
      pluginSubmission: SendMessageRequest["pluginSubmission"],
    ) => Promise<void>
  >(async () => {});
  const submitProgrammaticallyThroughRef = useCallback(
    (
      options: ExperimentalComposerSubmitOptions,
      pluginSubmission: SendMessageRequest["pluginSubmission"],
    ) => submitProgrammaticallyRef.current(options, pluginSubmission),
    [],
  );
  const normalPluginComposerHost = useMemo<PluginComposerHost>(
    () => ({
      scope: { kind: "thread", threadId: thread.id },
      textEffectKey: promptDraft.storageKey,
      getCurrent: promptDraft.getCurrent,
      subscribeDraft: promptDraft.subscribe,
      setDraft: promptDraft.setDraft,
      focus: focusBottomPluginComposer,
      submit: submitProgrammaticallyThroughRef,
    }),
    [
      focusBottomPluginComposer,
      promptDraft.getCurrent,
      promptDraft.setDraft,
      promptDraft.storageKey,
      promptDraft.subscribe,
      submitProgrammaticallyThroughRef,
      thread.id,
    ],
  );
  const hasPromptDraftInput = currentPromptDraftInput.length > 0;
  const canSubmitModifierShortcut = canSubmitFollowUpShortcut({
    hasPromptDraftInput,
    isFollowUpSubmitting: isComposerSubmitting,
    isQueueMutationPending,
    queuedMessageCount: queuedMessages.length,
    runtimeDisplayStatus,
    submitModeKind: submitMode.kind,
  });
  const followUpExecutionSelection = useMemo<FollowUpExecutionSelection>(() => {
    if (!hasConcreteDefaultExecutionOptions) {
      return null;
    }
    return {
      model: effectiveSelectedModel,
      supportsServiceTier,
      serviceTier,
      reasoningLevel: followUpReasoningLevel,
      permissionMode,
      executionInputSources,
    };
  }, [
    effectiveSelectedModel,
    executionInputSources,
    hasConcreteDefaultExecutionOptions,
    permissionMode,
    followUpReasoningLevel,
    serviceTier,
    supportsServiceTier,
  ]);
  const omitInheritedReasoningDuringLocalSwitch =
    !isCloud &&
    isHarnessSwitchPending &&
    pendingSwitch?.reasoningLevel === undefined &&
    !saveReasoning.isPending;
  const finalizeLocalFollowUpRequest = useCallback(
    <
      T extends {
        reasoningLevel?: ReasoningLevel;
        executionInputSources?: typeof executionInputSources;
      },
    >(
      request: T | null,
    ): T | null => {
      if (request === null || !omitInheritedReasoningDuringLocalSwitch) {
        return request;
      }
      const {
        reasoningLevel: _staleReasoning,
        executionInputSources: sources,
        ...rest
      } = request;
      if (!sources || sources.reasoningLevel === undefined) {
        return rest as T;
      }
      const { reasoningLevel: _staleSource, ...keptSources } = sources;
      return { ...rest, executionInputSources: keptSources } as T;
    },
    [omitInheritedReasoningDuringLocalSwitch],
  );
  const compactThread = useCompactThread();
  const freshThread = useFreshThread({
    thread,
    providerId: pendingSwitch?.providerId ?? thread.providerId,
    execution: followUpExecutionSelection,
  });
  // Cloud checks Core's per-harness compact capability so unsupported harnesses
  // don't show a button that fails with 409. A fresh thread reuses this
  // thread's folder, which only Local threads can share. A child stays put:
  // its parent waits for a report from this thread.
  const canCompact = isCloud
    ? cloudFeatureSupported(cloudConnection.data, thread.providerId, "compact")
    : providers.find((provider) => provider.id === thread.providerId)
        ?.capabilities.supportsManualCompaction === true;
  const canStartFreshThread =
    !isCloud &&
    thread.parentThreadId === null &&
    onCreateNewThreadInEnvironment !== undefined;
  const { mutate: compactThreadMutate } = compactThread;
  const { start: startFreshThread } = freshThread;
  // The Codex window is one global setting: Local threads take it on the next
  // turn, a Cloud thread keeps the window it started with.
  const isCodexThread = thread.providerId === "codex";
  const generalSettings = useSystemConfig({ enabled: isCodexThread }).data
    ?.generalSettings;
  const { mutate: updateGeneralSettings, isPending: savingGeneralSettings } =
    useUpdateGeneralSettings();
  const contextWindowActions = useMemo<ThreadContextWindowActions | undefined>(
    () =>
      shouldHideComposer || moving
        ? undefined
        : {
            codexWindow:
              isCodexThread && generalSettings
                ? {
                    value: generalSettings.codexContextWindow,
                    hint: isCloud
                      ? "New Cloud threads, and Local threads from the next turn. This one keeps its window."
                      : "Local threads from the next turn, and new Cloud threads.",
                    disabled: savingGeneralSettings,
                    onChange: (next) =>
                      updateGeneralSettings({
                        ...generalSettings,
                        codexContextWindow: next,
                      }),
                  }
                : undefined,
            onCompact: canCompact
              ? () => compactThreadMutate(thread.id)
              : undefined,
            onFreshThread: canStartFreshThread
              ? () => void startFreshThread()
              : undefined,
            pending: compactThread.isPending
              ? "compact"
              : freshThread.isPending
                ? "fresh"
                : null,
            working: thread.status !== "idle" && thread.status !== "error",
          },
    [
      canCompact,
      canStartFreshThread,
      compactThread.isPending,
      compactThreadMutate,
      freshThread.isPending,
      generalSettings,
      isCloud,
      isCodexThread,
      moving,
      savingGeneralSettings,
      updateGeneralSettings,
      shouldHideComposer,
      startFreshThread,
      thread.id,
      thread.status,
    ],
  );

  const {
    checkBeforeSubmit: checkUncensoredBeforeSubmit,
    gate: uncensoredGate,
    setGate: setUncensoredGate,
  } = useUncensoredSubmitGate(pendingSwitch?.providerId ?? thread.providerId);

  const { blockedReason: localAuthBlockedReason, header: localAuthHeader } =
    useLocalThreadAuthGate({
      active: !isCloud && !shouldHideComposer,
      providerId: pendingSwitch?.providerId ?? thread.providerId,
      environmentId: thread.environmentId,
      hostId:
        thread.environmentId === null ? executionOptionsRouting.hostId : undefined,
      canSwitchProvider:
        !isCloud && !moving && !providerSwitchDisabledReason && !isHarnessSwitchPending,
      offeredProviderIds: providerOptions.map((option) => option.value),
      onSelectProviderModel: handleSelectModel,
    });

  const sendCloudDraft = useCallback(async (steer: boolean): Promise<boolean> => {
    const submittedDraft = promptDraft.getCurrent();
    const draftEdits = withDraftEdits(thread.id, promptDraftToInput(submittedDraft));
    const submittedInput = draftEdits.input;
    if (!cloudModel || submittedInput.length === 0 || movingToLocal) return false;
    if (!(await checkUncensoredBeforeSubmit())) return false;
    const request = {
      id: thread.id,
      input: submittedInput,
      model: cloudModel,
      reasoningLevel: cloudReasoning,
      permissionMode: "full" as const,
      mode: steer && thread.status === "active" ? "steer-if-active" as const : "queue-if-active" as const,
    };
    const cleared = promptDraft.clearIfCurrentMatches(submittedDraft);
    draftEdits.commit();
    const recoverPayload =
      remoteMac && canRecoverCloudSend(submittedInput)
        ? { recoverCloudDelivery: true as const }
        : {};
    let pinned: { key: string; value: string } | undefined;
    let releasePending = holdPendingPromptMessage(
      promptDraft.storageKey,
      submittedDraft,
    );
    try {
      await withCloudroomRequestId(
        thread.id,
        request,
        async ({ requestId, entry }) => {
          pinned = entry;
          if (entry) {
            releasePending();
            releasePending = holdPendingPromptMessage(
              promptDraft.storageKey,
              submittedDraft,
              entry,
            );
          }
          await sendMessage.mutateAsync({
            ...request,
            requestId,
            ...recoverPayload,
          });
          clearCloudroomRequestId(thread.id, requestId);
        },
      );
      releasePending();
      return true;
    } catch (error) {
      releasePending();
      draftEdits.rollback();
      // Unless surely refused, it waits as a failed message that keeps its request ID: never resent on its own.
      promptDraft.restoreFailedSend(submittedDraft, { cleared, refused: isDefiniteRejection(error), request: pinned });
      showMutationErrorToast({ error, fallbackMessage: "Cloud message was not confirmed", lifecycleOperation: "send_message" });
      return false;
    }
  }, [checkUncensoredBeforeSubmit, remoteMac, cloudModel, cloudReasoning, movingToLocal, promptDraft, sendMessage, thread.id, thread.status]);

  // Reads the stored draft, not this render's copy: a voice message can send after the user leaves.
  // Resolves true once the message is sent or queued.
  const handleSend = useCallback(async (): Promise<boolean> => {
    if (isCloud) return sendCloudDraft(false);
    if (localAuthBlockedReason !== null) return false;
    const submittedDraft = promptDraft.getCurrent();
    const draftEdits = withDraftEdits(thread.id, promptDraftToInput(submittedDraft));
    const submittedInput = draftEdits.input;
    const isQueuingMessage = shouldQueueFollowUpMessage(runtimeDisplayStatus);
    if (
      submittedInput.length === 0 ||
      (!isQueuingMessage && isDefaultExecutionOptionsLoading)
    ) {
      return false;
    }
    if (!(await checkUncensoredBeforeSubmit())) return false;

    const cleared = promptDraft.clearIfCurrentMatches(submittedDraft);
    dismissBottomAttachmentFailures();

    let committedDraftEdits = false;
    try {
      if (isQueuingMessage) {
        const request = finalizeLocalFollowUpRequest(
          buildCreateQueuedFollowUpRequest({
            threadId: thread.id,
            input: submittedInput,
            execution: followUpExecutionSelection,
          }),
        );
        if (request) {
          draftEdits.commit();
          committedDraftEdits = true;
          await createQueuedMessage.mutateAsync(request);
        }
      } else {
        const request = finalizeLocalFollowUpRequest(
          buildAutoFollowUpRequest({
            threadId: thread.id,
            input: submittedInput,
            execution: followUpExecutionSelection,
          }),
        );
        if (request) {
          draftEdits.commit();
          committedDraftEdits = true;
          await sendMessage.mutateAsync(request);
        }
      }
      return true;
    } catch (nextError) {
      if (committedDraftEdits) draftEdits.rollback();
      promptDraft.restoreFailedSend(submittedDraft, { cleared, refused: isDefiniteRejection(nextError) });
      showMutationErrorToast({
        error: nextError,
        fallbackMessage: isQueuingMessage
          ? "Failed to queue message"
          : "Failed to send message",
        lifecycleOperation: isQueuingMessage ? "queue_message" : "send_message",
      });
      return false;
    }
  }, [
    checkUncensoredBeforeSubmit,
    isCloud,
    localAuthBlockedReason,
    sendCloudDraft,
    createQueuedMessage,
    finalizeLocalFollowUpRequest,
    followUpExecutionSelection,
    isDefaultExecutionOptionsLoading,
    promptDraft,
    sendMessage,
    dismissBottomAttachmentFailures,
    thread.id,
    runtimeDisplayStatus,
  ]);
  // "Fix checks" / "Address review": the same send as Enter, with the banner's prompt instead of the draft.
  const handlePullRequestFix = useCallback(
    async (text: string) => {
      if (isCloud && (!cloudModel || movingToLocal)) return;
      if (!isCloud && localAuthBlockedReason !== null) return;
      const input: PromptInput[] = [{ type: "text", text, mentions: [] }];
      const isQueuingMessage = shouldQueueFollowUpMessage(runtimeDisplayStatus);
      const fallbackMessage = isQueuingMessage
        ? "Failed to queue message"
        : "Failed to send message";
      const lifecycleOperation = isQueuingMessage
        ? "queue_message"
        : "send_message";
      try {
        if (isCloud) {
          await sendMessage.mutateAsync({
            id: thread.id,
            input,
            model: cloudModel!,
            reasoningLevel: cloudReasoning,
            permissionMode: "full",
            mode: "queue-if-active",
            requestId: crypto.randomUUID(),
          });
        } else if (isQueuingMessage) {
          const request = finalizeLocalFollowUpRequest(
            buildCreateQueuedFollowUpRequest({
              threadId: thread.id,
              input,
              execution: followUpExecutionSelection,
            }),
          );
          if (request) await createQueuedMessage.mutateAsync(request);
        } else {
          const request = finalizeLocalFollowUpRequest(
            buildAutoFollowUpRequest({
              threadId: thread.id,
              input,
              execution: followUpExecutionSelection,
            }),
          );
          if (request) await sendMessage.mutateAsync(request);
        }
      } catch (error) {
        showMutationErrorToast({
          error,
          fallbackMessage,
          lifecycleOperation,
        });
      }
    },
    [
      cloudModel,
      cloudReasoning,
      createQueuedMessage,
      finalizeLocalFollowUpRequest,
      followUpExecutionSelection,
      isCloud,
      localAuthBlockedReason,
      movingToLocal,
      runtimeDisplayStatus,
      sendMessage,
      thread.id,
    ],
  );
  const pullRequestSection =
    useMemo<ThreadPromptPullRequestSection | null>(() => {
      if (!pullRequest) {
        return null;
      }
      return {
        pullRequest,
        ...(onDismissPullRequest ? { onDismiss: onDismissPullRequest } : {}),
        actions: {
          isPending: isEnvironmentActionPending,
          onFix: handlePullRequestFix,
          ...(onPullRequestReady ? { onMarkReady: onPullRequestReady } : {}),
          ...(onPullRequestMerge ? { onMerge: onPullRequestMerge } : {}),
          ...(onPullRequestDraft
            ? { onConvertToDraft: onPullRequestDraft }
            : {}),
          ...(onPullRequestMerge
            ? { selectedMergeMethod: pullRequestMergeMethod }
            : {}),
        },
      };
    }, [
      handlePullRequestFix,
      isEnvironmentActionPending,
      onDismissPullRequest,
      onPullRequestDraft,
      onPullRequestMerge,
      onPullRequestReady,
      pullRequest,
      pullRequestMergeMethod,
    ]);
  const handleHardQueue = useCallback(async () => {
    if (localAuthBlockedReason !== null) return;
    if (isCloud && (!cloudModel || movingToLocal)) return;
    if (isCloud && !(await checkUncensoredBeforeSubmit())) return;
    const submittedDraft = currentPromptDraft;
    const draftEdits = withDraftEdits(thread.id, currentPromptDraftInput);
    // A Cloud thread runs the Cloud model and settings, as its normal send does, not this Mac's.
    const request = isCloud && cloudModel
      ? draftEdits.input.length === 0 ? null : {
          id: thread.id,
          input: draftEdits.input,
          model: cloudModel,
          reasoningLevel: cloudReasoning,
          permissionMode: "full" as const,
        }
      : finalizeLocalFollowUpRequest(
          buildCreateQueuedFollowUpRequest({
            threadId: thread.id,
            input: draftEdits.input,
            execution: followUpExecutionSelection,
          }),
        );
    if (!request) return;
    const cleared = promptDraft.clearIfCurrentMatches(submittedDraft);
    draftEdits.commit();
    dismissBottomAttachmentFailures();
    try {
      await createQueuedMessage.mutateAsync({ ...request, hardQueue: true });
    } catch (nextError) {
      draftEdits.rollback();
      promptDraft.restoreFailedSend(submittedDraft, { cleared, refused: isDefiniteRejection(nextError) });
      showMutationErrorToast({
        error: nextError,
        fallbackMessage: "Failed to queue message",
        lifecycleOperation: "queue_message",
      });
    }
  }, [
    checkUncensoredBeforeSubmit,
    cloudModel,
    cloudReasoning,
    createQueuedMessage,
    currentPromptDraft,
    currentPromptDraftInput,
    finalizeLocalFollowUpRequest,
    followUpExecutionSelection,
    isCloud,
    localAuthBlockedReason,
    movingToLocal,
    promptDraft,
    dismissBottomAttachmentFailures,
    thread.id,
  ]);
  const submitProgrammatically = useCallback(
    async (
      submitOptions: ExperimentalComposerSubmitOptions,
      pluginSubmission: SendMessageRequest["pluginSubmission"],
    ) => {
      if (moving) {
        throw new Error("Wait for Teleport to finish.");
      }
      if (localAuthBlockedReason !== null) {
        throw new Error(localAuthBlockedReason);
      }
      if (isDefaultExecutionOptionsLoading) {
        throw new Error("This thread's execution settings are still loading.");
      }
      const submittedDraft = promptDraft.getCurrent();
      const draftEdits = withDraftEdits(
        thread.id,
        promptDraftToInput(submittedDraft),
      );
      const request = finalizeLocalFollowUpRequest(
        buildAutoFollowUpRequest({
          threadId: thread.id,
          input: draftEdits.input,
          execution: followUpExecutionSelection,
        }),
      );
      if (request === null) {
        throw new Error("Type a message before submitting it.");
      }
      const clearedSubmittedDraft =
        promptDraft.clearIfCurrentMatches(submittedDraft);
      draftEdits.commit();
      dismissBottomAttachmentFailures();
      const payload = {
        ...request,
        ...(submitOptions.sendAt === undefined
          ? {}
          : { sendAt: submitOptions.sendAt }),
        ...(pluginSubmission === undefined ? {} : { pluginSubmission }),
      };
      try {
        await sendMessage.mutateAsync(payload);
      } catch (scheduleError) {
        draftEdits.rollback();
        if (clearedSubmittedDraft) {
          promptDraft.restoreFailedSend(submittedDraft, { cleared: true, refused: isDefiniteRejection(scheduleError) });
        }
        throw new Error(
          getMutationErrorMessage({
            error: scheduleError,
            fallbackMessage: "Failed to submit message",
            lifecycleOperation: "send_message",
          }),
        );
      }
    },
    [
      finalizeLocalFollowUpRequest,
      followUpExecutionSelection,
      isDefaultExecutionOptionsLoading,
      localAuthBlockedReason,
      moving,
      promptDraft,
      sendMessage,
      dismissBottomAttachmentFailures,
      thread.id,
    ],
  );
  useEffect(() => {
    submitProgrammaticallyRef.current = submitProgrammatically;
  }, [submitProgrammatically]);

  const handleModifierSubmit = useCallback(async () => {
    if (!canSubmitModifierShortcut || localAuthBlockedReason !== null) {
      return;
    }
    if (isCloud && currentPromptDraftInput.length > 0) {
      await sendCloudDraft(true);
      return;
    }

    const submittedDraft = currentPromptDraft;
    const draftEdits = withDraftEdits(thread.id, currentPromptDraftInput);
    const submittedInput = draftEdits.input;
    const shortcutRequest = buildFollowUpShortcutRequest({
      execution: followUpExecutionSelection,
      input: submittedInput,
      queuedMessages: queuedMessagesRef.current,
      threadId: thread.id,
    });
    if (!shortcutRequest) {
      return;
    }

    if (shortcutRequest.kind === "draft") {
      const cleared = promptDraft.clearIfCurrentMatches(submittedDraft);
      draftEdits.commit();
      dismissBottomAttachmentFailures();
      await runWhileFollowUpShortcutSending(
        setIsFollowUpShortcutSending,
        async () => {
          try {
            const request = finalizeLocalFollowUpRequest(
              shortcutRequest.request,
            );
            if (request) await sendMessage.mutateAsync(request);
          } catch (nextError) {
            draftEdits.rollback();
            promptDraft.restoreFailedSend(submittedDraft, { cleared, refused: isDefiniteRejection(nextError) });
            showMutationErrorToast({
              error: nextError,
              fallbackMessage: "Failed to send message",
              lifecycleOperation: "send_message",
            });
          }
        },
      );
      return;
    }

    const queuedMessageId = shortcutRequest.request.queuedMessageId;
    if (queuedMessagesRef.current[0]?.id !== queuedMessageId) {
      return;
    }

    await runWhileFollowUpShortcutSending(
      setIsFollowUpShortcutSending,
      async () => {
        await sendQueuedMessageById({
          guard: "current-head",
          messageId: queuedMessageId,
          mode: shortcutRequest.request.mode,
        });
      },
    );
  }, [
    canSubmitModifierShortcut,
    currentPromptDraft,
    currentPromptDraftInput,
    finalizeLocalFollowUpRequest,
    followUpExecutionSelection,
    isCloud,
    localAuthBlockedReason,
    promptDraft,
    queuedMessagesRef,
    sendCloudDraft,
    sendMessage,
    sendQueuedMessageById,
    dismissBottomAttachmentFailures,
    thread.id,
  ]);

  const handleSendQueuedMessage = useCallback(
    (messageId: string) => {
      void sendQueuedMessageById({
        guard: "exists",
        messageId,
        mode: shouldSteerWhenReady ? "steer" : "auto",
      });
    },
    [sendQueuedMessageById, shouldSteerWhenReady],
  );

  const bottomFocusEndKey = `${composerFocusRequestNonce}:${bottomPluginFocusNonce}`;

  const handleToggleBannerSection = useCallback(
    (section: ThreadPromptContextBannerExpandedSection | null) => {
      const next = expandedBannerSection === section ? null : section;
      setExpandedBannerSection(next);
      if (next === "git") {
        const environmentId =
          !thread.environmentId && thread.executionTarget === "cloud"
            ? cloudGitEnvironmentId(thread.id)
            : thread.environmentId;
        if (environmentId) {
          invalidateEnvironmentWorkspaceStateQueries({
            environmentId,
            queryClient,
          });
        }
      }
    },
    [
      expandedBannerSection,
      queryClient,
      thread.environmentId,
      thread.executionTarget,
      thread.id,
    ],
  );
  const isUnarchiveCurrentThreadPending =
    unarchiveThread.isPending && unarchiveThread.variables?.id === thread.id;
  const handleUnarchiveCurrentThread = useCallback(() => {
    unarchiveThread.mutate({ id: thread.id });
  }, [thread.id, unarchiveThread]);
  const bottomAttachmentsConfig = useMemo(
    () => ({
      items: currentPromptDraft.attachments,
      projectId,
      isAttaching: isAttachingBottomFiles,
      failures: bottomAttachmentFailures,
      onDismissFailure: dismissBottomAttachmentFailures,
      onAttachFiles: handleAttachBottomFiles,
      onRemove: promptDraft.removeAttachment,
      tooBig: tooBigFiles.config,
    }),
    [
      bottomAttachmentFailures,
      dismissBottomAttachmentFailures,
      currentPromptDraft.attachments,
      handleAttachBottomFiles,
      isAttachingBottomFiles,
      projectId,
      promptDraft.removeAttachment,
      tooBigFiles.config,
    ],
  );
  const runCopyCommand = useCopyCommand(
    thread.id,
    promptDraft.clearIfCurrentMatches,
  );
  const { ask, popup: confirmPopup } = useConfirm();
  const runTeleportCommand = useCallback(
    (draft: PromptDraftState): boolean => {
      if (draft.text.trim() !== "/teleport" || draft.attachments.length > 0) return false;
      if (isDirectorThread) {
        appToast.error(DIRECTOR_TELEPORT_MESSAGE);
        return true;
      }
      const start = canTeleportLocal ? startTeleportLocal : canTeleport ? startTeleport : null;
      if (!start) return false;
      const teleport = () => {
        promptDraft.clearIfCurrentMatches(draft);
        start();
      };
      // Same warning as the menu's "(one way)": cancelling keeps the draft and sends nothing (#4395).
      if (canTeleportLocal && toLocalOneWay)
        void ask({ title: "Move this thread to Local?", description: CURSOR_ONE_WAY, confirmLabel: "Teleport", confirmVariant: "default" }).then((yes) => { if (yes) teleport(); });
      else teleport();
      return true;
    },
    [ask, canTeleport, canTeleportLocal, isDirectorThread, promptDraft, startTeleport, startTeleportLocal, toLocalOneWay],
  );
  const handleBottomComposerSubmit = useCallback(() => {
    if (runCopyCommand(currentPromptDraft) || runTeleportCommand(currentPromptDraft)) return;
    void handleSend();
  }, [currentPromptDraft, handleSend, runCopyCommand, runTeleportCommand]);
  const handleBottomComposerModifierSubmit = useCallback(() => {
    if (runCopyCommand(currentPromptDraft) || runTeleportCommand(currentPromptDraft)) return;
    void handleModifierSubmit();
  }, [currentPromptDraft, handleModifierSubmit, runCopyCommand, runTeleportCommand]);
  const handleBottomComposerHardQueueSubmit = useCallback(() => {
    if (runCopyCommand(currentPromptDraft) || runTeleportCommand(currentPromptDraft)) return;
    void handleHardQueue();
  }, [currentPromptDraft, handleHardQueue, runCopyCommand, runTeleportCommand]);
  const handleInlineComposerSubmit = useCallback(() => {
    void handleSaveInlineQueuedMessage();
  }, [handleSaveInlineQueuedMessage]);
  const wakeCloudThread = useCloudThreadWake(thread.id, isCloud && isPaneVisible, Boolean((cloudState.data?.waiting || cloudState.data?.restore) && !cloudState.data?.waking));
  const setBottomComposerText = promptDraft.setTextAndMentions;
  const handleBottomComposerMessageChange = useCallback<FollowUpComposerProps["onChangeMessage"]>(
    (text, mentions) => {
      setBottomComposerText(text, mentions);
      if (text.trim()) wakeCloudThread("typing");
    },
    [setBottomComposerText, wakeCloudThread],
  );

  const promptSuggestion = usePromptSuggestion(
    thread.id,
    isPaneVisible &&
      isPaneFocused &&
      runtimeDisplayStatus === "idle" &&
      !isStopRequested &&
      promptSuggestionTurnKey !== null &&
      currentPromptDraft.text.trim() === "",
    promptSuggestionTurnKey ?? thread.updatedAt,
  );
  const handlePromptSuggestionEvent = useCallback(
    (action: PromptSuggestionAction) => reportPromptSuggestion(thread.id, action),
    [thread.id],
  );
  const threadTitle = getThreadDisplayTitle(thread);
  const inlineVoiceTarget = useMemo(
    () => ({
      draftScope: { kind: "thread" as const, projectId, threadId: thread.id },
      label: threadTitle,
      inline: true,
    }),
    [projectId, thread.id, threadTitle],
  );
  const voiceTarget = useMemo(
    () => ({ ...inlineVoiceTarget, inline: false, send: handleSend }),
    [handleSend, inlineVoiceTarget],
  );
  const bottomComposerConfig = useMemo<FollowUpComposerProps>(
    () => ({
      history: {
        currentDraft: currentPromptDraft,
        entries: promptHistoryDrafts,
        onSelectEntry: promptDraft.setDraft,
        resetKey: thread.id,
      },
      isFollowUpSubmitting: isComposerSubmitting,
      message: currentPromptDraft.text,
      mentionRanges: currentPromptDraft.mentions,
      onChangeMessage: handleBottomComposerMessageChange,
      onModifierSubmit: handleBottomComposerModifierSubmit,
      onHardQueueSubmit: handleBottomComposerHardQueueSubmit,
      onSubmit: handleBottomComposerSubmit,
      compactPromptPlaceholder,
      promptPlaceholder,
      promptPlaceholderHint,
      ghostText: promptSuggestion,
      onGhostText: handlePromptSuggestionEvent,
      canModifierSubmit: (!isCloud || cloudSteerSupported) && canSubmitModifierShortcut,
      steerActiveThreadOnEnter: isCloud ? cloudSteerSupported && steerActiveThreadOnEnter : steerActiveThreadOnEnter,
      submitMode: moving ? { kind: "ready" } : submitMode,
      threadRuntimeDisplayStatus: runtimeDisplayStatus,
      voiceTarget,
    }),
    [
      isCloud,
      canSubmitModifierShortcut,
      compactPromptPlaceholder,
      currentPromptDraft,
      handleBottomComposerHardQueueSubmit,
      handleBottomComposerMessageChange,
      handleBottomComposerModifierSubmit,
      handleBottomComposerSubmit,
      isComposerSubmitting,
      moving,
      promptHistoryDrafts,
      promptPlaceholder,
      promptPlaceholderHint,
      promptSuggestion,
      handlePromptSuggestionEvent,
      promptDraft.setDraft,
      runtimeDisplayStatus,
      steerActiveThreadOnEnter,
      cloudSteerSupported,
      submitMode,
      thread.id,
      voiceTarget,
    ],
  );
  const sentMessageEditInput = useMemo(
    () => (sentMessageEdit ? promptDraftToInput(sentMessageEdit.draft) : []),
    [sentMessageEdit],
  );
  const [sentMessageReasoningChoice, setSentMessageReasoningChoice] = useState<{
    operationId: string;
    level: ReasoningLevel;
  } | null>(null);
  const chooseSentMessageReasoning = useCallback(
    (level: ReasoningLevel) => {
      if (sentMessageEdit) {
        setSentMessageReasoningChoice({
          operationId: sentMessageEdit.operationId,
          level,
        });
      }
    },
    [sentMessageEdit],
  );
  const sentMessageExecutionSelection = useMemo<FollowUpExecutionSelection>(() => {
    const selection = isCloud
      ? cloudState.data && {
          model: cloudState.data.model,
          reasoningLevel: cloudReasoning,
          permissionMode: "full" as const,
          serviceTier: cloudFastSupported ? serviceTier : ("default" as const),
          supportsServiceTier: cloudFastSupported,
          executionInputSources: {},
        }
      : followUpExecutionSelection;
    if (!selection) return null;
    if (
      !sentMessageReasoningChoice ||
      sentMessageReasoningChoice.operationId !== sentMessageEdit?.operationId
    ) return selection;
    return {
      ...selection,
      reasoningLevel: sentMessageReasoningChoice.level,
      executionInputSources: {
        ...selection.executionInputSources,
        reasoningLevel: "explicit",
      },
    };
  }, [
    isCloud,
    cloudState.data,
    cloudReasoning,
    cloudFastSupported,
    serviceTier,
    followUpExecutionSelection,
    sentMessageReasoningChoice,
    sentMessageEdit?.operationId,
  ]);
  const canSubmitSentMessageEdit =
    sentMessageEdit !== undefined &&
    sentMessageExecutionSelection !== null &&
    sentMessageEditInput.length > 0 &&
    submitMode.kind !== "blocked" &&
    !shouldHideComposer &&
    !isDefaultExecutionOptionsLoading &&
    !isAttachingSentMessageFiles &&
    !isFollowUpSubmitting &&
    !isExecutionUpdatePending &&
    !isQueueMutationPending &&
    !sentMessageEdit.isSubmitting &&
    queuedMessages.length === 0 &&
    activeBackgroundAgentCount === 0 &&
    activeWorkflows.length === 0 &&
    activeBackgroundCommands.length === 0;
  const sentMessageEditSubmitMode = useMemo<FollowUpSubmitMode>(
    () =>
      canSubmitSentMessageEdit || sentMessageEditInput.length === 0
        ? { kind: "ready" }
        : submitMode.kind === "blocked"
          ? submitMode
          : { kind: "blocked", reason: "unavailable" },
    [canSubmitSentMessageEdit, sentMessageEditInput.length, submitMode],
  );
  const handleSentMessageEditSubmit = useCallback(() => {
    if (!sentMessageEdit || !canSubmitSentMessageEdit) {
      return;
    }
    sentMessageEdit.onSubmit({
      execution: sentMessageExecutionSelection,
      input: sentMessageEditInput,
    });
  }, [
    canSubmitSentMessageEdit,
    sentMessageExecutionSelection,
    sentMessageEdit,
    sentMessageEditInput,
  ]);
  const bottomExecutionConfig = useMemo(
    () => ({
      disabled: isHarnessSwitchPending,
      switching: isHarnessSwitchPending,
      providerSwitchDisabledReason,
      modelSwitchDisabledReason,
      hideLocalOnly: isCloud,
      providerRouting:
        thread.environmentId === null
          ? executionOptionsRouting
          : { environmentId: thread.environmentId },
      provider: {
        options: providerOptions,
        selectedId: pendingSwitch?.providerId ?? selectedProviderId,
        hasMultiple: hasMultipleProviders,
      },
      model: {
        active: effectiveSelectedModel
          ? { model: effectiveSelectedModel }
          : null,
        selected: selectedModel,
        options: modelOptions,
        moreOptions: moreModelOptions,
        isLoading: isLoadingModels,
        loadFailed: modelLoadFailed,
        loadError: modelLoadError,
        onChange: pickLocalModel,
      },
      serviceTier: {
        value: serviceTier,
        onChange: setServiceTier,
        supported: supportsServiceTier,
        supportByProvider: serviceTierSupportByProvider,
        fastLabel: serviceTierFastLabel,
        ultraFast,
      },
      reasoning: {
        value: followUpReasoningLevel,
        options: reasoningOptions,
        onChange: handleReasoningChange,
      },
      onSelectModel: handleSelectModel,
      selectModel: selectShortcut,
    }),
    [
      effectiveSelectedModel,
      executionOptionsRouting,
      hasMultipleProviders,
      handleSelectModel,
      selectShortcut,
      pickLocalModel,
      isLoadingModels,
      modelLoadFailed,
      modelLoadError,
      modelOptions,
      moreModelOptions,
      providerOptions,
      followUpReasoningLevel,
      reasoningOptions,
      isHarnessSwitchPending,
      providerSwitchDisabledReason,
      modelSwitchDisabledReason,
      isCloud,
      handleReasoningChange,
      pendingSwitch?.providerId,
      selectedModel,
      selectedProviderId,
      serviceTier,
      ultraFast,
      serviceTierSupportByProvider,
      setServiceTier,
      supportsServiceTier,
      serviceTierFastLabel,
      thread.environmentId,
    ],
  );
  const compactExecutionConfig = useMemo(() => {
    const {
      onSelectModel: _onSelectModel,
      selectModel: _selectModel,
      provider: lockedProvider,
      ...lockedExecution
    } = bottomExecutionConfig;
    return {
      ...lockedExecution,
      provider: { ...lockedProvider, selectedId: thread.providerId },
    };
  }, [bottomExecutionConfig, thread.providerId]);
  const sentMessageExecutionConfig = useMemo(
    () => ({
      ...compactExecutionConfig,
      lockModelSelection: true,
      disabled: sentMessageEdit?.isSubmitting ?? false,
      provider: { ...compactExecutionConfig.provider, hasMultiple: false },
      model: {
        ...compactExecutionConfig.model,
        active: sentMessageExecutionSelection
          ? { model: sentMessageExecutionSelection.model }
          : null,
        selected: sentMessageExecutionSelection?.model ?? compactExecutionConfig.model.selected,
        isLoading: isCloud ? !cloudState.data : compactExecutionConfig.model.isLoading,
        loadFailed: isCloud ? false : compactExecutionConfig.model.loadFailed,
        loadError: isCloud ? null : compactExecutionConfig.model.loadError,
      },
      reasoning: {
        value: sentMessageExecutionSelection?.reasoningLevel ?? reasoningLevel,
        options: isCloud ? cloudFollowUpReasoningOptions : reasoningOptions,
        onChange: chooseSentMessageReasoning,
      },
      serviceTier: { ...compactExecutionConfig.serviceTier, supported: false },
    }),
    [
      compactExecutionConfig,
      sentMessageEdit?.isSubmitting,
      sentMessageExecutionSelection,
      isCloud,
      cloudState.data,
      reasoningLevel,
      cloudFollowUpReasoningOptions,
      reasoningOptions,
      chooseSentMessageReasoning,
    ],
  );
  const inlineExecutionConfig = useMemo(() => {
    if (!inlineEditingQueuedMessage) return null;
    return {
      ...compactExecutionConfig,
      model: {
        ...compactExecutionConfig.model,
        active: { model: inlineEditingQueuedMessage.model },
        selected: inlineEditingQueuedMessage.model,
      },
      serviceTier: {
        ...compactExecutionConfig.serviceTier,
        value: inlineEditingQueuedMessage.serviceTier,
      },
      reasoning: {
        ...compactExecutionConfig.reasoning,
        value: inlineEditingQueuedMessage.reasoningLevel,
      },
    };
  }, [compactExecutionConfig, inlineEditingQueuedMessage]);

  const bottomPermissionConfig = useMemo(
    () => ({
      value: hasConcreteDefaultExecutionOptions ? permissionMode : undefined,
      options: hasConcreteDefaultExecutionOptions ? permissionModeOptions : [],
      onChange: setPermissionMode,
      supported:
        hasConcreteDefaultExecutionOptions && supportsPermissionModeSelection,
    }),
    [
      hasConcreteDefaultExecutionOptions,
      permissionMode,
      permissionModeOptions,
      setPermissionMode,
      supportsPermissionModeSelection,
    ],
  );
  const inlinePermissionConfig = useMemo(
    () =>
      inlineEditingQueuedMessage
        ? {
            ...bottomPermissionConfig,
            value: inlineEditingQueuedMessage.permissionMode,
          }
        : null,
    [bottomPermissionConfig, inlineEditingQueuedMessage],
  );

  const environmentSummary = useMemo(
    () =>
      isCloud || thread.environmentId !== null ? (
        <ThreadEnvironmentSummary
          projectName={projectName}
          environmentLabel={
            teleporting || movingToLocal ? "Teleporting" : isCloud ? cloudPlace : environmentLabel
          }
          environmentCompactLabel={
            teleporting || movingToLocal ? "Teleporting" : isCloud ? cloudPlace : environmentCompactLabel
          }
          environmentHost={isCloud ? undefined : environmentHost}
          environmentIcon={movingToLocal ? "Loading" : teleporting ? "Laptop" : isCloud ? (onVps ? "Server" : "Cloud") : environmentIcon}
          environmentProviderName={isCloud ? cloudPlace : environmentProviderName}
          environmentMachineProvider={isCloud ? undefined : environmentMachineProvider}
          environmentCheckout={isCloud ? cloudCheckout : environmentCheckout}
          onCreateNewThreadInEnvironment={
            isCloud ? undefined : onCreateNewThreadInEnvironment
          }
          onTeleportToCloud={canTeleport ? startTeleport : undefined}
          onTeleportToLocal={canTeleportLocal ? startTeleportLocal : undefined}
          teleportToLocalLabel={toLocalLabel}
        />
      ) : null,
    [
      isCloud,
      onVps,
      cloudPlace,
      teleporting,
      canTeleport,
      startTeleport,
      movingToLocal,
      canTeleportLocal,
      startTeleportLocal,
      toLocalLabel,
      cloudCheckout,
      environmentCheckout,
      environmentCompactLabel,
      environmentHost,
      environmentIcon,
      environmentLabel,
      environmentMachineProvider,
      environmentProviderName,
      onCreateNewThreadInEnvironment,
      projectName,
      thread.environmentId,
    ],
  );
  const activePromptModeCard = useMemo(
    () => (
      <ThreadPromptModeCard
        activePromptMode={activePromptMode}
        isExitPending={cancelThreadPlan.isPending}
        isExpanded={isPromptModeExpanded}
        onExitPlanMode={handleCancelPlan}
        onToggle={() => setIsPromptModeExpanded((value) => !value)}
      />
    ),
    [
      activePromptMode,
      cancelThreadPlan.isPending,
      handleCancelPlan,
      isPromptModeExpanded,
    ],
  );
  const activeGoalCard = useMemo(
    () => (
      <ThreadGoalCard
        goal={goal}
        isClearPending={clearThreadGoal.isPending}
        isStatusPending={setThreadGoalStatus.isPending}
        isExpanded={isGoalExpanded}
        onClearGoal={handleClearGoal}
        onSetGoalStatus={handleSetGoalStatus}
        onToggle={() => setIsGoalExpanded((value) => !value)}
      />
    ),
    [
      clearThreadGoal.isPending,
      goal,
      handleClearGoal,
      handleSetGoalStatus,
      isGoalExpanded,
      setThreadGoalStatus.isPending,
    ],
  );
  const inlineEditSessionId = inlineEditingQueuedMessage?.editSessionId ?? null;
  const inlineEditQueuedMessageId =
    inlineEditingQueuedMessage?.queuedMessageId ?? null;
  const queuedMessagePluginComposerHost =
    useMemo<PluginComposerHost | null>(() => {
      if (inlineEditSessionId === null || inlineEditQueuedMessageId === null) {
        return null;
      }
      const session = {
        editSessionId: inlineEditSessionId,
        queuedMessageId: inlineEditQueuedMessageId,
      };
      const getCurrent = () =>
        readInlineQueuedMessageDraft(
          inlineEditingQueuedMessageRef,
          session,
          ENDED_EDIT_SESSION_DRAFT,
        );
      return {
        scope: {
          kind: "queued-message",
          threadId: thread.id,
          queuedMessageId: inlineEditQueuedMessageId,
        },
        textEffectKey: `queued-message:${thread.id}:${inlineEditQueuedMessageId}:${inlineEditSessionId}`,
        getCurrent,
        subscribeDraft: subscribeInlineQueuedDraft,
        setDraft: (draft) =>
          writeInlineQueuedMessageDraft(
            inlineEditingQueuedMessageRef,
            session,
            draft,
            commitInlineQueuedMessage,
          ),
        isOpen: () => getCurrent() !== ENDED_EDIT_SESSION_DRAFT,
        focus: focusInlinePluginComposer,
      };
    }, [
      commitInlineQueuedMessage,
      focusInlinePluginComposer,
      inlineEditQueuedMessageId,
      inlineEditSessionId,
      inlineEditingQueuedMessageRef,
      subscribeInlineQueuedDraft,
      thread.id,
    ]);
  const queuedMessageEditor = useMemo(() => {
    if (
      !inlineEditingQueuedMessage ||
      !inlineExecutionConfig ||
      !inlinePermissionConfig ||
      !queuedMessagePluginComposerHost
    ) {
      return null;
    }
    const { editSessionId, queuedMessageId } = inlineEditingQueuedMessage;
    const inlineEditor: QueuedMessageInlineEditor = {
      queuedMessageId,
      queuedMessageIndex: inlineEditingQueuedMessage.queuedMessageIndex,
      onDismiss: dismissInlineQueuedMessageEditor,
      content: buildInlineDraftComposer({
        attachments: {
          items: activeComposerDraft.attachments,
          projectId,
          isAttaching: isAttachingInlineFiles,
          failures: inlineAttachmentFailures,
          onDismissFailure: dismissInlineAttachmentFailures,
          onAttachFiles: handleAttachInlineFiles,
          onRemove: removeActiveComposerAttachment,
        },
        canModifierSubmit:
          activeComposerDraftInput.length > 0 && !isUpdateQueuedMessagePending,
        compactPromptPlaceholder,
        composerId: `${THREAD_DETAIL_COMPOSER_TEXTAREA_ID}-queued-${queuedMessageId}`,
        draft: activeComposerDraft,
        editFocusNonce,
        execution: inlineExecutionConfig,
        focusSessionKey: editSessionId,
        historyResetKey: `${thread.id}:${editSessionId}`,
        isSubmitting: isUpdateQueuedMessagePending,
        onChangeMessage: handleComposerMessageChange,
        onSelectHistoryEntry: setActiveComposerDraft,
        permission: inlinePermissionConfig,
        pluginComposerHost: queuedMessagePluginComposerHost,
        promptActions: inlinePromptActions,
        promptPlaceholder,
        submit: handleInlineComposerSubmit,
        submitMode: { kind: "ready" },
        textEffects: queuedComposerTextEffects,
        threadRuntimeDisplayStatus: runtimeDisplayStatus,
        typeahead: inlineTypeaheadConfig,
        voiceTarget: inlineVoiceTarget,
        collapseResetKey: `queued-message:${queuedMessageId}`,
      }),
    };
    return inlineEditor;
  }, [
    activeComposerDraft,
    activeComposerDraftInput.length,
    compactPromptPlaceholder,
    dismissInlineQueuedMessageEditor,
    editFocusNonce,
    handleAttachInlineFiles,
    handleComposerMessageChange,
    handleInlineComposerSubmit,
    inlineAttachmentFailures,
    dismissInlineAttachmentFailures,
    inlineEditingQueuedMessage,
    inlineExecutionConfig,
    inlinePermissionConfig,
    isAttachingInlineFiles,
    isUpdateQueuedMessagePending,
    projectId,
    inlinePromptActions,
    promptPlaceholder,
    queuedComposerTextEffects,
    queuedMessagePluginComposerHost,
    removeActiveComposerAttachment,
    runtimeDisplayStatus,
    setActiveComposerDraft,
    thread.id,
    inlineTypeaheadConfig,
    inlineVoiceTarget,
  ]);
  usePublishPluginComposerHost(
    queuedMessageEditor
      ? queuedMessagePluginComposerHost
      : normalPluginComposerHost,
  );
  const sentMessageEditOperationId = sentMessageEdit?.operationId ?? null;
  const sentMessagePluginComposerHost =
    useMemo<PluginComposerHost | null>(() => {
      if (sentMessageEditOperationId === null) {
        return null;
      }
      const operationId = sentMessageEditOperationId;
      const getCurrent = () =>
        readSentMessageEditDraft(
          sentMessageEditRef,
          operationId,
          ENDED_EDIT_SESSION_DRAFT,
        );
      return {
        scope: { kind: "thread", threadId: thread.id },
        textEffectKey: `sent-message:${thread.id}:${operationId}`,
        getCurrent,
        subscribeDraft: subscribeSentMessageEditDraft,
        setDraft: (nextDraft) =>
          writeSentMessageEditDraft(sentMessageEditRef, operationId, nextDraft),
        isOpen: () => getCurrent() !== ENDED_EDIT_SESSION_DRAFT,
        focus: focusInlinePluginComposer,
      };
    }, [
      focusInlinePluginComposer,
      sentMessageEditOperationId,
      sentMessageEditRef,
      subscribeSentMessageEditDraft,
      thread.id,
    ]);
  const sentMessageEditorPortal = useMemo(() => {
    if (!sentMessageEdit?.hostElement || !sentMessagePluginComposerHost) {
      return null;
    }
    const { draft, hostElement, operationId } = sentMessageEdit;
    return createPortal(
      <InlineMessageEditorFrame
        cancelLabel="Stop editing sent message"
        label="Editing message"
        onCancel={sentMessageEdit.onCancel}
        variant="cap"
      >
        {buildInlineDraftComposer({
          attachments: {
            items: draft.attachments,
            projectId,
            isAttaching: isAttachingSentMessageFiles,
            failures: sentMessageAttachmentFailures,
            onDismissFailure: dismissSentMessageAttachmentFailures,
            onAttachFiles: handleAttachSentMessageFiles,
            onRemove: (path) => {
              sentMessageEdit.updateDraft((current) => ({
                ...current,
                attachments: current.attachments.filter(
                  (attachment) => attachment.path !== path,
                ),
              }));
            },
          },
          canModifierSubmit: canSubmitSentMessageEdit,
          compactPromptPlaceholder: "Edit message",
          composerId: `${THREAD_DETAIL_COMPOSER_TEXTAREA_ID}-sent-${operationId}`,
          draft,
          editFocusNonce,
          execution: sentMessageExecutionConfig,
          executionReadOnly: false,
          focusSessionKey: operationId,
          historyResetKey: `${thread.id}:${operationId}`,
          isSubmitting: sentMessageEdit.isSubmitting,
          onChangeMessage: (text, mentions) =>
            sentMessageEdit.updateDraft((current) => ({
              ...current,
              text,
              mentions,
            })),
          onEscape: sentMessageEdit.onCancel,
          onSelectHistoryEntry: (nextDraft) =>
            sentMessageEdit.updateDraft(() => nextDraft),
          permission: {
            ...bottomPermissionConfig,
            value: sentMessageExecutionSelection?.permissionMode,
            supported: !isCloud && bottomPermissionConfig.supported,
          },
          pluginComposerHost: sentMessagePluginComposerHost,
          promptActions: inlinePromptActions,
          promptPlaceholder: "Edit message",
          submit: handleSentMessageEditSubmit,
          submitMode: sentMessageEditSubmitMode,
          submitTitle: "Submit edit (Enter)",
          suppressPluginComposerCustomizations: true,
          textEffects: sentMessageComposerTextEffects,
          threadRuntimeDisplayStatus: runtimeDisplayStatus,
          typeahead: inlineTypeaheadConfig,
          voiceTarget: inlineVoiceTarget,
          collapseResetKey: `sent-message:${operationId}`,
        })}
      </InlineMessageEditorFrame>,
      hostElement,
    );
  }, [
    bottomPermissionConfig,
    canSubmitSentMessageEdit,
    sentMessageExecutionConfig,
    sentMessageExecutionSelection,
    isCloud,
    editFocusNonce,
    handleAttachSentMessageFiles,
    handleSentMessageEditSubmit,
    isAttachingSentMessageFiles,
    projectId,
    inlinePromptActions,
    runtimeDisplayStatus,
    sentMessageAttachmentFailures,
    dismissSentMessageAttachmentFailures,
    sentMessageComposerTextEffects,
    sentMessageEdit,
    sentMessageEditSubmitMode,
    sentMessagePluginComposerHost,
    thread.id,
    inlineTypeaheadConfig,
    inlineVoiceTarget,
  ]);
  const childPendingInteractionBanners = useMemo(
    () =>
      childPendingInteractions.map((item) => (
        <ThreadPendingInteractionBanner
          key={item.interaction.id}
          interaction={item.interaction}
          sourceThread={{ href: item.href, title: item.childTitle }}
          threadId={item.childThreadId}
        />
      )),
    [childPendingInteractions],
  );
  // An archived thread has no composer, so its harness and repo show faintly beside the banner instead.
  const archivedContext = useMemo(
    () =>
      thread.archivedAt === null ? null : (
        <>
          <ThreadHarnessSummary providerId={thread.providerId} />
          {environmentSummary}
        </>
      ),
    [environmentSummary, thread.archivedAt, thread.providerId],
  );
  // "Review with GPT-6.3 Astra" (docs/scopes/review-offers.md). Not while a review already waits in the queue.
  const canOfferReview =
    isPaneVisible &&
    thread.parentThreadId === null &&
    (runtimeDisplayStatus === "idle" || runtimeDisplayStatus === "active") &&
    !shouldHideComposer &&
    !isStopRequested &&
    !moving &&
    !macOff &&
    !activePendingInteraction &&
    (!isCloud || cloudState.data?.awake === true) &&
    !queuedMessages.some(({ content }) => asksForReview(formatQueuedMessagePreview(content, { truncate: false })));
  const promptStack = useMemo(
    () => (
      <>
        {childPendingInteractionBanners}
        {activeWorkflows.map((workflow) => (
          <ThreadWorkflowCard
            key={workflow.id}
            workflow={workflow}
            isExpanded={expandedWorkflowIds.has(workflow.id)}
            onToggle={() => toggleWorkflowExpanded(workflow.id)}
          />
        ))}
        {activePromptModeCard}
        {activeGoalCard}
        <ThreadTodoCard
          pendingTodos={
            thread.archivedAt === null && environmentGoneStatus === null
              ? pendingTodos
              : null
          }
          isExpanded={isTodoExpanded}
          onToggle={() => setIsTodoExpanded((value) => !value)}
        />
        {environmentHostId &&
        thread.archivedAt === null &&
        environmentGoneStatus === null ? (
          <ThreadMachineStatus hostId={environmentHostId} />
        ) : null}
        <ThreadPromptContextBanner
          archivedSection={
            thread.archivedAt !== null
              ? {
                  archivedAt: thread.archivedAt,
                  ...(isDirectorThread
                    ? {}
                    : {
                        onUnarchive: handleUnarchiveCurrentThread,
                        unarchivePending: isUnarchiveCurrentThreadPending,
                      }),
                }
              : null
          }
          environmentGoneSection={
            environmentGoneStatus === null
              ? null
              : { status: environmentGoneStatus }
          }
          pullRequestSection={pullRequestSection}
          gitSection={
            workspaceChangedFilesSection
              ? {
                  changedFiles: workspaceChangedFilesSection,
                  mergeBase: contextBannerMergeBase,
                  onPromptBannerFileClick: canUseGitUi
                    ? onChangedFileClick
                    : ignorePromptBannerFileClick,
                }
              : null
          }
          gitSectionPending={workspaceStatusPending}
          archivedContext={archivedContext}
          expandedSection={expandedBannerSection}
          onToggleSection={handleToggleBannerSection}
          leading={
            backgroundAgents.length > 0 ? (
              <ThreadBackgroundCommandsCard
                commands={backgroundAgents}
                isExpanded={isBackgroundCommandsExpanded}
                onToggle={() =>
                  setIsBackgroundCommandsExpanded((value) => !value)
                }
              />
            ) : canOfferReview ? (
              <ReviewOffer key={thread.id} threadId={thread.id} running={runtimeDisplayStatus === "active"} />
            ) : null
          }
        />
        {modelFallback ? (
          <ThreadModelFallbackCard
            key={`${thread.id}:${modelFallback.sourceSeq}`}
            fallback={modelFallback}
            threadId={thread.id}
            queuedMessageCount={Math.max(queuedMessageCount, queuedMessages.length)}
          />
        ) : null}
        {shouldHideComposer ? null : queuedMessagesPending ? (
          <QueuedMessagesPendingCard queuedMessageCount={queuedMessageCount} />
        ) : (
          <QueuedMessagesList
            attachedToComposer={true}
            queuedMessages={queuedMessages}
            resolveMentionLink={resolveMentionLink}
            attachmentProjectId={projectId}
            inlineEditor={queuedMessageEditor ?? undefined}
            reorderable={!isCloud || cloudConnection.data?.queue_reorder === true}
            sendAction={shouldSteerWhenReady ? "steer-when-ready" : "send-now"}
            sendFirstOnly={isCloud && thread.status !== "active"}
            sendDisabled={
              submitMode.kind === "blocked" ||
              runtimeDisplayStatus === "waiting-for-host" ||
              isQueueMutationPending ||
              moving
            }
            actionDisabled={isQueueMutationPending}
            processingMessageId={displayedProcessingQueuedMessage?.id ?? null}
            processingAction={displayedProcessingQueuedMessage?.action ?? null}
            onSend={handleSendQueuedMessage}
            onReorder={handleReorderQueuedMessage}
            onEdit={beginEditQueuedMessage}
            onDelete={handleDeleteQueuedMessage}
          />
        )}
      </>
    ),
    [
      archivedContext,
      canOfferReview,
      canUseGitUi,
      childPendingInteractionBanners,
      contextBannerMergeBase,
      environmentHostId,
      expandedBannerSection,
      handleDeleteQueuedMessage,
      beginEditQueuedMessage,
      onChangedFileClick,
      handleReorderQueuedMessage,
      handleSendQueuedMessage,
      handleToggleBannerSection,
      handleUnarchiveCurrentThread,
      environmentGoneStatus,
      isDirectorThread,
      isUnarchiveCurrentThreadPending,
      isQueueMutationPending,
      moving,
      queuedMessageEditor,
      activeGoalCard,
      activePromptModeCard,
      isTodoExpanded,
      activeWorkflows,
      expandedWorkflowIds,
      toggleWorkflowExpanded,
      backgroundAgents,
      isBackgroundCommandsExpanded,
      modelFallback,
      pullRequestSection,
      pendingTodos,
      displayedProcessingQueuedMessage,
      isCloud,
      cloudConnection.data?.queue_reorder,
      thread.status,
      queuedMessageCount,
      queuedMessages,
      queuedMessagesPending,
      resolveMentionLink,
      runtimeDisplayStatus,
      shouldSteerWhenReady,
      shouldHideComposer,
      submitMode.kind,
      thread.archivedAt,
      thread.id,
      projectId,
      workspaceChangedFilesSection,
      workspaceStatusPending,
    ],
  );

  const pendingInteractionNode = useMemo(() => {
    if (!activePendingInteraction || shouldHideComposer) {
      return null;
    }
    return (
      <ThreadPendingInteractionBanner
        interaction={activePendingInteraction}
        threadId={thread.id}
      />
    );
  }, [activePendingInteraction, shouldHideComposer, thread.id]);
  // A chat-card request (GPU, browser control setup) shows at the end of the chat (ThreadDetailView) and leaves the composer in place.
  const pendingInteractionInChat =
    activePendingInteraction?.origin?.kind === "plugin" &&
    isChatCardPluginInteraction(
      activePendingInteraction.origin.pluginId,
      activePendingInteraction.origin.rendererId,
    );
  const pendingInteractionStack = useMemo(
    () => (
      <>
        {childPendingInteractionBanners}
        {activePromptMode ? activePromptModeCard : null}
        {goal ? activeGoalCard : null}
      </>
    ),
    [
      activeGoalCard,
      activePromptMode,
      activePromptModeCard,
      childPendingInteractionBanners,
      goal,
    ],
  );

  const remoteDisconnected = remoteMac && (macLostAt !== null || cloudState.error instanceof OtherMacUnavailableError);
  const cloudFetchFailed = cloudState.error instanceof TypeError || cloudState.error instanceof OtherMacUnavailableError;
  const cloudOffline = cloudFetchFailed || (typeof navigator !== "undefined" && !navigator.onLine);
  const cloudError = cloudState.data?.move === "moving" ? undefined : retryCloudStart.error?.message ?? (cloudFetchFailed ? undefined : cloudState.error?.message) ?? cloudState.data?.error;
  const cloudReconnectingNow = Boolean(!cloudError && (cloudOffline || cloudState.data?.reconnecting));
  const [cloudReconnectingLong, setCloudReconnectingLong] = useState(false);
  useEffect(() => {
    if (!cloudReconnectingNow) return;
    const timer = window.setTimeout(() => setCloudReconnectingLong(true), CLOUD_RECONNECTING_GRACE_MS);
    return () => { window.clearTimeout(timer); setCloudReconnectingLong(false); };
  }, [cloudReconnectingNow]);
  // A server restarting (or full) shows the website's words at once: the thread waits, nothing failed.
  const cloudRestore = cloudError ? null : cloudState.data?.restore ?? null;
  const cloudWaiting = cloudError || cloudRestore ? null : cloudState.data?.waiting ?? null;
  const cloudReconnecting = Boolean(cloudWaiting) || (!cloudRestore && cloudReconnectingNow && cloudReconnectingLong);
  const vpsNotice = cloudState.data?.vps || cloudState.data?.move ? <VpsThreadNotice threadId={thread.id} move={cloudState.data.move} outOfMemory={cloudState.data.outOfMemory} /> : null;
  const cloudLimitNotice = isCloud && !shouldHideComposer ? cloudState.data?.usageLimit ? null : cloudState.data?.disk ? <><CloudDiskNotice key={thread.id} threadId={thread.id} disk={cloudState.data.disk} awake={cloudState.data.awake} vps={cloudState.data.vps} />{vpsNotice}</> : vpsNotice : null;
  const cloudFixPrompt = cloudError || cloudState.data?.failedStart ? cloudThreadFixPrompt(thread.id, thread.providerId, cloudError) : null;
  const cloudStatusKey = `${thread.id}|${cloudState.data?.failedStart ? "failed" : ""}|${cloudError ?? ""}`;
  const cloudStatusDismissed = dismissedCloudStatus === cloudStatusKey;
  const cloudWaitingLink = cloudWaiting ? splitUpgradeLink(cloudWaiting) : null;
  const cloudErrorLink = cloudError ? splitUpgradeLink(plainError(cloudError)) : null;
  const cloudStateFresh = !cloudState.isStale || cloudState.isFetchedAfterMount;
  const cloudAwake = cloudState.data ? cloudState.data.awake : true;
  const cloudWaking = Boolean(cloudState.data?.sessionId && cloudState.data.waking && !cloudAwake);
  const cloudPendingDelivery = (cloudState.data?.pendingDelivery ?? 0) > 0;
  const cloudWaitingForSend = Boolean(
    cloudState.data?.sessionId &&
      (cloudPendingDelivery ||
        sendMessage.isPending ||
        ((runtimeDisplayStatus === "starting" || runtimeDisplayStatus === "active") && !cloudAwake)),
  );
  const cloudRestoreCard =
    cloudStateFresh &&
    !cloudError &&
    !cloudReconnectingNow &&
    !cloudReconnecting &&
    !cloudState.data?.paused &&
    !cloudState.data?.failedStart &&
    !teleporting &&
    !movingToLocal ? (
      <CloudRestoreNotice
        key={thread.id}
        restore={cloudRestore}
        awake={cloudAwake}
        waking={cloudWaking}
        agentStarting={cloudPendingDelivery || Boolean(cloudState.data?.agentWaking)}
        waitingForSend={cloudWaitingForSend}
      />
    ) : null;
  const cloudReconnectingPill = cloudReconnecting ? (
    <CloudReconnectingPill
      cloudOffline={cloudOffline}
      waitingText={cloudWaitingLink?.text ?? cloudState.data?.reconnectReason ?? null}
      showRetry={!cloudWaiting}
      hasUpgradeLink={Boolean(cloudWaitingLink?.hasLink)}
      showContinueFromCopy={Boolean(cloudWaiting && cloudState.data?.fromCopy)}
      threadId={thread.id}
      isFetching={cloudState.isFetching}
      onRetry={() => {
        void requestCloudThreadWake(thread.id, "retry").finally(() => void cloudState.refetch());
      }}
      onUpgrade={() => openUpgrade("limit_link")}
    />
  ) : null;
  const cloudNotice = cloudLimitNotice ?? (isCloud && !remoteDisconnected && !shouldHideComposer && !loginRow && !cloudState.data?.usageLimit && (cloudError || cloudRestoreCard || cloudReconnecting || cloudState.data?.failedStart) ? (<>
    {cloudRestoreCard}
    {cloudReconnectingPill}
    {cloudFixPrompt && !cloudStatusDismissed && <div role="alert" aria-label="Cloud thread status" className="flex min-w-0 max-w-full items-center gap-2 justify-self-center rounded-full border border-border bg-background py-1 pl-3 pr-1.5 text-xs text-muted-foreground">
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
      <span className="truncate text-foreground" title={cloudErrorLink?.text ?? undefined}>{cloudErrorLink ? cloudErrorLink.text : "Cloud thread didn't start"}</span>
      {cloudErrorLink?.hasLink && <button type="button" className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-primary" onClick={() => openUpgrade("limit_link")}>Upgrade</button>}
      {cloudState.data?.failedStart && <button type="button" className="shrink-0 text-foreground underline underline-offset-2 disabled:opacity-50" disabled={retryCloudStart.isPending} onClick={() => retryCloudStart.mutate()}>Retry</button>}
      {cloudState.isError && !cloudFetchFailed && <button type="button" className="shrink-0 text-foreground underline underline-offset-2 disabled:opacity-50" disabled={cloudState.isFetching} onClick={() => void cloudState.refetch()}>Reconnect</button>}
      <span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
      <FixPrompt iconOnly prompt={cloudFixPrompt} />
      <button type="button" aria-label="Dismiss" className="flex size-5 shrink-0 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground" onClick={() => setDismissedCloudStatus(cloudStatusKey)}><Icon name="X" className="size-3" aria-hidden /></button>
    </div>}
  </>) : null);

  // The one card above the chat input (ADR 20261111-222457). It sits right on the input, unless queued messages already do.
  // It renders in one place and the cards move themselves there with CSS: moving it in the tree would rebuild it and lose a shown hint.
  const cardsOnInput =
    queuedMessageCount === 0 &&
    queuedMessages.length === 0 &&
    !queuedMessagesPending;
  const slotCards = shouldHideComposer ? null : (
    <>
      {!isCloud && !teleporting && canTeleport && <TryCloudCard threadId={thread.id} active={thread.status === "active"} attached={cardsOnInput} onMove={startTeleport} />}
      <SitesCard threadId={thread.id} turn={thread.latestAttentionAt} idle={runtimeDisplayStatus === "idle" && !isStopRequested} attached={cardsOnInput} />
      <SkillSuggestionCard threadId={thread.id} idle={runtimeDisplayStatus === "idle" && !isStopRequested && currentPromptDraft.text.trim() === ""} turnKey={thread.updatedAt} attached={cardsOnInput}
        onUse={(prompt) => { setBottomComposerText(prompt, []); void handleSend(); }} />
      <BuildNextCard working={runtimeDisplayStatus === "active" && !isStopRequested && !pendingInteractionNode} attached={cardsOnInput} />
      <StarCard active={thread.status === "active"} attached={cardsOnInput} />
      <RatingPill />
      <DesktopUpdateCard attached={cardsOnInput} />
    </>
  );

  const cloudOpenCodeModelsRef =
    isCloud && thread.providerId === "acp-opencode"
      ? cloudOpenCodeCatalog(cloudConnection.data)
      : null;
  const cloudModelPartition = useMemo(() => {
    const combined = [...modelOptions, ...moreModelOptions];
    return (
      partitionCloudOpenCodeModelOptions(combined, cloudOpenCodeModelsRef) ?? {
        primary: combined,
        more: [],
      }
    );
  }, [modelOptions, moreModelOptions, cloudOpenCodeModelsRef]);

  const cloudEnvId = cloudState.data?.cloudEnvironmentId;
  const mcpNotice = isCloud && claudeThread && !shouldHideComposer && cloudEnvId !== undefined
    ? <CloudMcpSignInNotice key={cloudEnvId} envId={cloudEnvId} />
    : null;
  const bottomContent = (
    <FollowUpPromptBox
      id={THREAD_DETAIL_COMPOSER_TEXTAREA_ID}
      header={localAuthHeader}
      submitBlockedReason={localAuthBlockedReason}
      threadProviderId={isCloud || (modelCatalogIsVerified && selectedProviderId === thread.providerId) ? thread.providerId : undefined}
      cloudShortcutModels={isCloud ? (shortcutHarness?.idle_set_model ? shortcutHarness.models?.map(({ model }) => model) ?? [] : []) : undefined}
      attachments={bottomAttachmentsConfig}
      stack={<>{!isCloud && !teleporting && <TeleportCheckCard error={teleport.error} models={[...modelOptions, ...moreModelOptions]} reasoning={reasoningLevel} usedTokens={contextWindowUsage?.usedTokens ?? null} levelsFor={(model) => cloudReasoningLevels(cloudConnection.data, thread.providerId, model)} onTeleport={(choice) => teleport.mutate(choice)} onDismiss={teleport.reset} />}{slotCards}{thread.teleport && !movingToLocal && <TeleportNotice thread={thread} pendingDelivery={cloudState.data?.pendingDelivery} paused={cloudState.data?.paused} sending={sendMessage.isPending} />}{movingToLocal && <TeleportLocalNotice step={thread.teleportLocalStep} />}{thread.projectCopy && <ProjectCopyNotice thread={thread} />}{cloudNotice}{mcpNotice}{!isCloud && !shouldHideComposer && sessionMissing && <MissingSessionNotice threadId={thread.id} />}{!shouldHideComposer && <FailedMessageNotice storageKey={promptDraft.storageKey} />}{pendingInteractionNode && !pendingInteractionInChat ? pendingInteractionStack : promptStack}</>}
      pendingInteraction={pendingInteractionInChat ? undefined : pendingInteractionNode}
      activePromptMode={activePromptMode}
      composer={shouldHideComposer || transferredChild ? null : bottomComposerConfig}
      executionReadOnly={moving}
      permissionReadOnly={moving}
      pluginComposerHost={normalPluginComposerHost}
      pluginComposerScope={normalPluginComposerHost.scope}
      textEffects={promptTextEffects}
      collapseResetKey={thread.id}
      focusEndKey={bottomFocusEndKey}
      environmentSummary={environmentSummary}
      contextWindowUsage={contextWindowUsage ?? null}
      contextWindowNote={thread.providerId === "acp-cursor" && contextWindowUsage?.estimated ? "Cursor doesn't report token usage, so this is an estimate." : undefined}
      contextWindowActions={contextWindowActions}
      execution={isCloud ? {
        ...bottomExecutionConfig,
        provider: { ...bottomExecutionConfig.provider, selectedId: pendingSwitch?.providerId ?? thread.providerId, options: cloudProviderOptions, hasMultiple: cloudProviderOptions.length > 1 },
        model: { ...bottomExecutionConfig.model, active: cloudModel ? { model: cloudModel } : null, isLoading: !cloudModel, options: cloudModelPartition.primary, moreOptions: cloudModelPartition.more, loadFailed: false, loadError: null, onChange: (model: string) => handleSelectModel({ providerId: thread.providerId, model }) },
        reasoning: { ...bottomExecutionConfig.reasoning, value: cloudReasoning, options: cloudFollowUpReasoningOptions, onChange: handleReasoningChange },
        serviceTier: { ...bottomExecutionConfig.serviceTier, value: cloudFastSupported ? serviceTier : "default", supported: cloudFastSupported },
      } : bottomExecutionConfig}
      permission={isCloud ? { ...bottomPermissionConfig, value: "full", supported: false } : bottomPermissionConfig}
      typeahead={typeaheadConfig}
      promptActions={promptActions}
      telemetryExecution={isCloud ? "cloud_sandbox" : "local"}
    />
  );

  return (
    <PromptDraftContextsContext.Provider value={currentPromptDraft.contexts}>
      {sentMessageEditorPortal}
      {bottomContent}
      <UncensoredGateDialog
        gate={uncensoredGate}
        onClose={() => setUncensoredGate(null)}
        onGateChange={setUncensoredGate}
        onConfirmed={() => setUncensoredGate(null)}
      />
      {confirmPopup}
    </PromptDraftContextsContext.Provider>
  );
}

const CLOUD_RETRY_SPIN_MIN_MS = 600;
const CLOUD_RETRY_PULSE_MS = 760;

function CloudReconnectingPill({
  cloudOffline,
  waitingText,
  showRetry,
  hasUpgradeLink,
  showContinueFromCopy,
  threadId,
  isFetching,
  onRetry,
  onUpgrade,
}: {
  cloudOffline: boolean;
  waitingText: string | null;
  showRetry: boolean;
  hasUpgradeLink: boolean;
  showContinueFromCopy: boolean;
  threadId: string;
  isFetching: boolean;
  onRetry: () => void;
  onUpgrade: () => void;
}) {
  const [pulseKey, setPulseKey] = useState(0);
  const [pulseActive, setPulseActive] = useState(false);
  const [spinHold, setSpinHold] = useState(false);
  const timersRef = useRef<{ pulse: number | null; spin: number | null }>({
    pulse: null,
    spin: null,
  });

  useEffect(
    () => () => {
      if (timersRef.current.pulse !== null)
        window.clearTimeout(timersRef.current.pulse);
      if (timersRef.current.spin !== null)
        window.clearTimeout(timersRef.current.spin);
    },
    [],
  );

  const retrying = isFetching || spinHold;

  const handleRetry = () => {
    if (isFetching) return;
    if (timersRef.current.pulse !== null)
      window.clearTimeout(timersRef.current.pulse);
    if (timersRef.current.spin !== null)
      window.clearTimeout(timersRef.current.spin);
    setPulseKey((key) => key + 1);
    setPulseActive(true);
    setSpinHold(true);
    timersRef.current.spin = window.setTimeout(() => {
      timersRef.current.spin = null;
      setSpinHold(false);
    }, CLOUD_RETRY_SPIN_MIN_MS);
    timersRef.current.pulse = window.setTimeout(() => {
      timersRef.current.pulse = null;
      setPulseActive(false);
    }, CLOUD_RETRY_PULSE_MS);
    onRetry();
  };

  return (
    <div className="relative isolate flex min-w-0 max-w-full items-center justify-self-center overflow-hidden rounded-full border border-border bg-background text-xs text-muted-foreground">
      {pulseActive && (
        <span
          key={`wave-${pulseKey}`}
          aria-hidden
          className="cloud-retry-wave pointer-events-none absolute inset-0 z-0"
        />
      )}
      <div
        className={`relative z-10 flex min-w-0 items-center gap-2 py-1 pl-3 ${showRetry ? "pr-2.5" : "pr-3"}`}
      >
        <span className="relative flex size-1.5 shrink-0 items-center justify-center">
          {pulseActive && (
            <span
              key={`ping-${pulseKey}`}
              aria-hidden
              className="cloud-retry-dot-ping pointer-events-none absolute inset-0 rounded-full bg-warning"
            />
          )}
          <span
            key={pulseActive ? `dot-${pulseKey}` : "dot-rest"}
            aria-hidden
            className={`size-1.5 rounded-full bg-warning${pulseActive ? " cloud-retry-dot-flash" : ""}`}
          />
        </span>
        <span role="status" className="flex min-w-0 items-center gap-2">
          {cloudOffline && (
            <>
              <span className="text-foreground">Offline</span>
              <span aria-hidden>·</span>
            </>
          )}
          <span className="truncate" title={waitingText ?? undefined}>
            {waitingText ?? "Reconnecting…"}
          </span>
        </span>
        {hasUpgradeLink && (
          <>
            <span aria-hidden>·</span>
            <button
              type="button"
              className="shrink-0 cursor-pointer font-medium text-foreground underline underline-offset-2 hover:text-primary"
              onClick={onUpgrade}
            >
              Upgrade
            </button>
          </>
        )}
        {showContinueFromCopy && (
          <>
            <span aria-hidden>·</span>
            <ContinueFromCopyButton threadId={threadId} />
          </>
        )}
      </div>
      {showRetry && (
        <button
          type="button"
          data-retrying={retrying ? "true" : "false"}
          aria-busy={retrying}
          aria-disabled={isFetching}
          onClick={handleRetry}
          className="cloud-retry-cap relative z-10 inline-flex shrink-0 cursor-pointer items-center gap-1.5 self-stretch overflow-hidden rounded-r-full border-l border-border py-1 pl-2.5 pr-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className="cloud-retry-sheen pointer-events-none absolute inset-y-0 left-0 w-10 opacity-0"
          />
          <span className="cloud-retry-cap-inner relative z-10 inline-flex items-center gap-1.5">
            <Icon
              name="RotateCcw"
              aria-hidden
              className="cloud-retry-icon size-3 shrink-0"
            />
            <span>Retry</span>
          </span>
        </button>
      )}
    </div>
  );
}
