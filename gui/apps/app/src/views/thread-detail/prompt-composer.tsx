import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  asksForReview,
  cloudGitEnvironmentId,
  DIRECTOR_TELEPORT_MESSAGE,
  isBackgroundCommandTaskType,
  isMentionableHiddenThread,
  PERSONAL_PROJECT_ID,
  type PendingInteraction,
  type PromptInput,
  type ReasoningLevel,
  type ThreadPullRequest,
  type ThreadQueuedMessage,
  type ThreadTimelineActivePromptMode,
  type ThreadTimelineGoal,
  type ThreadTimelineModelFallback,
  type ThreadTimelinePendingTodos,
  type ThreadWithRuntime,
} from "@cloudroom/domain";
import type { ExperimentalComposerSubmitOptions } from "@cloudroom/plugin-sdk";
import type {
  PullRequestMergeMethod,
  SendMessageRequest,
  ThreadTimelineResponse,
  TimelineWorkflowWorkRow,
} from "@cloudroom/server-contract";
import {
  buildAutoFollowUpRequest,
  buildCreateQueuedFollowUpRequest,
  buildFollowUpShortcutRequest,
  buildFollowUpSubmitMode,
  canSubmitFollowUpShortcut,
  emptyPromptDraftState,
  formatQueuedMessagePreview,
  promptDraftToInput,
  shouldQueueFollowUpMessage,
  type FollowUpExecutionSelection,
  type PromptDraftAttachment,
  type PromptDraftState,
} from "@cloudroom/client-core";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import type { IconName } from "@cloudroom/shared-ui/icon";
import {
  onMacConnectionChange,
  OtherMacUnavailableError,
  otherMacLostAt,
  viewingOtherMac,
} from "@/cloud/mac-connection";
import { CloudMcpSignInNotice } from "@/components/CloudMcpSignIn";
import { openTeleportLogin } from "@/components/CodexConnectionPanel";
import { DesktopUpdateCard } from "@/components/layout/DesktopUpdateBanner";
import type { MachineLabelHost } from "@/components/machines/MachineLabel";
import { MissingSessionNotice } from "@/components/MissingSessionNotice";
import { UncensoredGateDialog } from "@/components/pickers/UncensoredGateDialog";
import type { MachineProviderPresentation } from "@/components/plugin/MachineProviderIcon";
import {
  useComposerHostDraftNotifier,
  usePublishPluginComposerHost,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import { FailedMessageNotice } from "@/components/promptbox/banner/FailedMessageNotice";
import {
  QueuedMessagesList,
  QueuedMessagesPendingCard,
  type QueuedMessageInlineEditor,
} from "@/components/promptbox/banner/QueuedMessagesList";
import { ThreadBackgroundCommandsCard } from "@/components/promptbox/banner/ThreadBackgroundCommandsCard";
import { ThreadGoalCard } from "@/components/promptbox/banner/ThreadGoalCard";
import { ThreadMachineStatus } from "@/components/promptbox/banner/ThreadMachineStatus";
import { ThreadModelFallbackCard } from "@/components/promptbox/banner/ThreadModelFallbackCard";
import {
  ThreadPromptContextBanner,
  type ContextBannerMergeBaseConfig,
  type ThreadPromptContextBannerExpandedSection,
  type ThreadPromptPullRequestSection,
} from "@/components/promptbox/banner/ThreadPromptContextBanner";
import { ThreadPromptModeCard } from "@/components/promptbox/banner/ThreadPromptModeCard";
import { ThreadTodoCard } from "@/components/promptbox/banner/ThreadTodoCard";
import { ThreadWorkflowCard } from "@/components/promptbox/banner/ThreadWorkflowCard";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { PromptDraftContextsContext } from "@/components/promptbox/editor/prompt-context-chip";
import {
  getCompactFollowUpPromptPlaceholder,
  getFollowUpPromptPlaceholder,
  getFollowUpPromptPlaceholderHint,
} from "@/components/promptbox/follow-up-placeholder";
import {
  FollowUpPromptBox,
  type FollowUpComposerProps,
  type FollowUpSubmitMode,
} from "@/components/promptbox/FollowUpPromptBox";
import { InlineMessageEditorFrame } from "@/components/promptbox/InlineMessageEditorFrame";
import { ReviewOffer } from "@/components/promptbox/ReviewOffer";
import {
  ThreadEnvironmentSummary,
  ThreadHarnessSummary,
} from "@/components/promptbox/ThreadEnvironmentSummary";
import { useTooBigFiles } from "@/components/promptbox/TooBigFiles";
import {
  reportPromptSuggestion,
  usePromptSuggestion,
  type PromptSuggestionAction,
} from "@/components/promptbox/usePromptSuggestion";
import { StarCard } from "@/components/StarPrompt";
import { BuildNextCard } from "@/components/thread/BuildNextCard";
import {
  useActiveComposerDraft,
  useComposerAttachmentUploads,
  useDraftAttachmentUploads,
  useInlineQueuedMessageEditing,
  useQueuedMessageActions,
} from "@/components/thread/embedded-chat/composer-hooks";
import {
  InlineDraftComposer,
  useQueuedInlineExecutionConfig,
} from "@/components/thread/embedded-chat/composer-shared";
import {
  getThreadStopGen,
  submitCloudDraft,
  trackThreadQueueWrite,
  trackThreadSend,
  useFencedThreadStop,
} from "@/components/thread/embedded-chat/thread-chat-session";
import { useComposerTypeahead } from "@/components/thread/embedded-chat/typeahead-hook";
import { useThreadExecutionModel } from "@/components/thread/embedded-chat/useThreadExecutionModel";
import { ThreadPendingInteractionBanner } from "@/components/thread/pending-interactions/ThreadPendingInteractionBanner";
import { ProjectCopyNotice } from "@/components/thread/ProjectCopyNotice";
import { RatingPill } from "@/components/thread/RatingPill";
import { SitesCard } from "@/components/thread/SitesCard";
import { SkillSuggestionCard } from "@/components/thread/SkillSuggestionCard";
import {
  canTeleportLocalThread,
  canTeleportThread,
  CURSOR_ONE_WAY,
  oneWayToLocal,
  teleportLocalLabel,
} from "@/components/thread/ThreadActionsMenu";
import { TeleportCheckCard } from "@/components/thread/TeleportCheckCard";
import {
  TeleportLocalNotice,
  TeleportNotice,
} from "@/components/thread/TeleportNotice";
import type { ThreadContextWindowActions } from "@/components/thread/timeline";
import { TryCloudCard } from "@/components/thread/TryCloudCard";
import { appToast } from "@/components/ui/app-toast";
import type {
  WorkspaceChangedFileSelection,
  WorkspaceChangedFilesSection,
} from "@/components/workspace/workspace-change-summary";
import { invalidateEnvironmentWorkspaceStateQueries } from "@/hooks/cache-owners/environment-cache-effects";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import {
  useCancelThreadPlan,
  useClearThreadGoal,
  useCompactThread,
  useCreateThreadQueuedMessage,
  useSetThreadGoalStatus,
  useStopThread,
} from "@/hooks/mutations/thread-runtime-mutations";
import { useUnarchiveThread } from "@/hooks/mutations/thread-state-mutations";
import {
  cloudFeatureSupported,
  cloudReasoningLevels,
  useCloudroomThreadWorkspace,
  useTeleportDirection,
  useTeleportLocal,
  useTeleportThread,
} from "@/hooks/queries/cloudroom-queries";
import { useProjectDisplayName } from "@/hooks/queries/sidebar-navigation-query";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  getLatestPendingInteraction,
  useThreadPromptHistory,
  useThreadQueuedMessages,
} from "@/hooks/queries/thread-queries";
import { showCloudSignIn, useCloudLocked } from "@/hooks/useCloudLocked";
import { useCloudThreadWake } from "@/hooks/useCloudThreadWake";
import { useCopyCommand } from "@/hooks/useCopyCommand";
import { useFreshThread } from "@/hooks/useFreshThread";
import { useLatestRef } from "@/hooks/useLatestRef";
import { usePromptHistoryEnabled } from "@/hooks/usePromptHistoryEnabled";
import { CLOUDROOM_CLOUD_PRIMARY } from "@/lib/cloudroom-environment-label";
import { promptHistoryEntriesToDrafts } from "@/lib/composer/inputs";
import { useComposerTextEffects } from "@/lib/composer/registry";
import {
  getMutationErrorMessage,
  isDefiniteRejection,
  showMutationErrorToast,
} from "@/lib/display/errors";
import {
  formatWorkspaceCheckoutDisplay,
  type WorkspaceCheckoutDisplay,
} from "@/lib/display/workspaces";
import { withDraftEdits } from "@/lib/draft-edits";
import { isChatCardPluginInteraction } from "@/lib/plugins/resolvers";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { CloudStatusNotices } from "./CloudStatusNotices";
import { useOptionalPaneContext } from "./PaneContext";
import type { SendMessageMutationLike } from "./threadDetailMutationTypes";
import { canEditWithQueueAndBackground } from "./useSentMessageEdit";

const COMPOSER_ID = "thread-detail-follow-up-composer";
const EMPTY_QUEUE: readonly ThreadQueuedMessage[] = [];
const CLOSED_DRAFT = emptyPromptDraftState();
const noopFileClick = () => {};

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

export interface ThreadDetailPromptAreaProps {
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
  childPendingInteractions: readonly import("@/hooks/queries/child-thread-pending-interactions").ChildThreadPendingAttention[];
  pullRequest: ThreadPullRequest | null;
  sendMessage: SendMessageMutationLike;
  sentMessageEdit?: ThreadDetailSentMessageEdit;
  steerActiveThreadOnEnter: boolean;
  composerFocusRequestNonce: number;
  promptSuggestionTurnKey?: string | number | null;
  thread: ThreadWithRuntime;
}

export function ThreadDetailPromptArea(props: ThreadDetailPromptAreaProps) {
  const {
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
  } = props;

  const queryClient = useQueryClient();
  const pane = useOptionalPaneContext();
  const isVisible = !(pane?.isHidden ?? false);
  const isFocused = pane?.isFocused ?? true;
  const isCloud = thread.executionTarget === "cloud";
  const isDirector = isMentionableHiddenThread(thread);
  const shouldHideComposer =
    environmentGoneStatus !== null || thread.archivedAt !== null;

  // Teleport and remote-Mac status.
  const teleport = useTeleportThread(thread.id);
  const teleportLocal = useTeleportLocal(thread.id);
  const teleporting = Boolean(
    thread.teleport && !["complete", "cancelled"].includes(thread.teleport.phase),
  );
  const transferredChild = Boolean(
    thread.teleport?.phase === "complete" && thread.teleport.owner !== thread.id,
  );
  const movingToLocal = useTeleportDirection(thread) === "local";
  // Moving either way keeps the composer and unsent draft; sending waits until move finishes (#2575).
  const moving = teleporting || movingToLocal;
  const cloudLocked = useCloudLocked();
  const canTeleport = canTeleportThread(thread);
  const canTeleportLocal = canTeleportLocalThread(thread) && !movingToLocal;
  const startTeleport = useCallback(
    () => (cloudLocked ? showCloudSignIn() : teleport.mutate("start")),
    [cloudLocked, teleport],
  );
  const startTeleportLocal = useCallback(
    () => teleportLocal.mutate(),
    [teleportLocal],
  );
  useEffect(() => {
    if (teleport.error) openTeleportLogin(teleport.error, thread.providerId);
  }, [teleport.error, thread.providerId]);

  const remoteMac = viewingOtherMac();
  const macLostAt = useSyncExternalStore(
    onMacConnectionChange,
    otherMacLostAt,
    () => null,
  );

  // Shared model/harness/reasoning/speed/permission/gate controller.
  const exec = useThreadExecutionModel({
    threadId: thread.id,
    threadProviderId: thread.providerId,
    threadStatus: thread.status,
    isCloud,
    isVisible,
    enabled: isVisible && thread.archivedAt === null,
    environmentId: thread.environmentId,
    environmentHostId,
    resetKey: thread.id,
    permissionPolicy: "editable",
    modelFallback,
    localAuthActive: !shouldHideComposer,
    moving,
  });

  const onVps = isCloud && exec.cloudState.data?.vps === true;
  const cloudPlace = onVps ? "VPS" : CLOUDROOM_CLOUD_PRIMARY;
  const cloudSteerSupported =
    isCloud &&
    cloudFeatureSupported(exec.cloudConnection.data, thread.providerId, "steer");

  const cloudWorkspace = useCloudroomThreadWorkspace(
    thread.id,
    isCloud && isVisible && Boolean(exec.cloudState.data?.sessionId),
  );
  const cloudCheckout = useMemo(() => {
    const ws = cloudWorkspace.data;
    if (!ws) return undefined;
    const display = ws.branch
      ? formatWorkspaceCheckoutDisplay({
          checkout: ws.head
            ? { kind: "branch", branchName: ws.branch, headSha: ws.head }
            : { kind: "unborn", branchName: ws.branch },
        })
      : ws.head
        ? formatWorkspaceCheckoutDisplay({
            checkout: { kind: "detached", headSha: ws.head },
          })
        : {
            ...formatWorkspaceCheckoutDisplay({
              checkout: {
                kind: "unknown",
                reason:
                  "No Git branch information is available for this cloud folder.",
              },
            }),
            label: "No Git repository",
          };
    return cloudWorkspace.isError
      ? {
          ...display,
          stale: true,
          title: `${display.title} (last known, cloud not reachable right now)`,
        }
      : display;
  }, [cloudWorkspace.data, cloudWorkspace.isError]);

  const queuedQuery = useThreadQueuedMessages(thread.id, { enabled: isVisible });
  // A Cloud thread's count can include messages that already ran, so only its list says what waits.
  const queuedPending = !isCloud && queuedQuery.data === undefined && queuedMessageCount > 0;

  const [bottomFocusNonce, setBottomFocusNonce] = useState(0);
  const [editFocusNonce, setEditFocusNonce] = useState(0);
  const [shortcutSending, setShortcutSending] = useState(false);

  const clearInlineUploadErrRef = useRef<() => void>(() => {});
  const inlineEdit = useInlineQueuedMessageEditing({
    ownerThreadId: thread.id,
    queuedMessages: queuedQuery.data ?? EMPTY_QUEUE,
    onBeginEdit: () => {
      clearInlineUploadErrRef.current();
      setEditFocusNonce((n) => n + 1);
    },
  });
  const queuedMessages = inlineEdit.shownQueuedMessages;
  const queuedRef = useLatestRef(queuedMessages);
  const inlineSessionRef = useLatestRef(inlineEdit.queuedMessageDraftSession);
  const drafts = useActiveComposerDraft({
    draftScope: { kind: "thread", projectId, threadId: thread.id },
    inlineDraft: inlineEdit.inlineEditingQueuedMessage?.draft ?? null,
    inlineSessionRef,
  });

  const sentEditRef = useLatestRef(sentMessageEdit);
  const addSentAttachment = useCallback(
    (attachment: PromptDraftAttachment) => {
      sentEditRef.current?.updateDraft((cur) =>
        cur.attachments.some((item) => item.path === attachment.path)
          ? cur
          : { ...cur, attachments: [...cur.attachments, attachment] },
      );
    },
    [sentEditRef],
  );
  const tooBigFiles = useTooBigFiles({
    draft: drafts.promptDraft.storageKey,
    projectId,
    agent: thread.providerId,
    cloud: isCloud && !onVps,
    add: drafts.promptDraft.addAttachment,
  });
  const uploads = useComposerAttachmentUploads({
    projectId,
    addDraftAttachment: drafts.promptDraft.addAttachment,
    tooBigFiles,
    inlineEditSessionId:
      inlineEdit.queuedMessageDraftSession?.editSessionId ?? null,
    inlineSessionRef,
  });
  const sentUploads = useDraftAttachmentUploads({
    projectId,
    target: sentMessageEdit
      ? { key: sentMessageEdit.operationId, addAttachment: addSentAttachment }
      : null,
  });
  const {
    dismissInlineAttachmentFailures,
    handleAttachBottomFiles,
    handleAttachInlineFiles,
  } = uploads;
  useLayoutEffect(() => {
    clearInlineUploadErrRef.current = () => dismissInlineAttachmentFailures();
  }, [dismissInlineAttachmentFailures]);

  const { typeaheadConfig, promptActions } = useComposerTypeahead({
    projectId: thread.projectId,
    mentionsProjectId: projectId,
    providerId: exec.creation.selectedProviderId,
    commandScope: isDirector ? "director" : "thread",
    environmentId: thread.environmentId,
    currentThreadId: thread.id,
    selectedProviderComposerActions:
      exec.creation.selectedProviderComposerActions,
    resolveMentionLink,
  });
  const inlineTypeahead = useComposerTypeahead({
    projectId: thread.projectId,
    mentionsProjectId: projectId,
    providerId: thread.providerId,
    commandScope: isDirector ? "director" : "thread",
    environmentId: thread.environmentId,
    currentThreadId: thread.id,
    selectedProviderComposerActions: exec.creation.providers.find(
      (p) => p.id === thread.providerId,
    )?.composerActions,
    resolveMentionLink,
  });

  const createQueuedMessage = useCreateThreadQueuedMessage();
  const stopThread = useStopThread();
  const cancelPlan = useCancelThreadPlan();
  const clearGoal = useClearThreadGoal();
  const setGoalStatus = useSetThreadGoalStatus();
  const unarchive = useUnarchiveThread();
  const compactThread = useCompactThread();

  const { isStopRequested, requestStop } = useFencedThreadStop(
    thread.id,
    stopThread,
    thread.status,
  );

  const queueActions = useQueuedMessageActions({
    threadId: thread.id,
    queuedMessages,
    sendProcessingPersistence: "until-left-queue",
    onSendSuccess: () => uploads.dismissInlineAttachmentFailures(),
    onSaveSuccess: () => uploads.dismissInlineAttachmentFailures(),
    inlineEditingQueuedMessage: inlineEdit.inlineEditingQueuedMessage,
    dismissInlineQueuedMessageEditor:
      inlineEdit.dismissInlineQueuedMessageEditor,
    activeComposerDraftInput: drafts.activeComposerDraftInput,
    stopMutate: stopThread.mutate,
  });

  const runtimeStatus = thread.runtime.displayStatus;
  const steerWhenReady =
    runtimeStatus === "provisioning" || runtimeStatus === "starting";
  const activeInteraction = getLatestPendingInteraction(pendingInteractions);
  const interactionInChat =
    activeInteraction?.origin?.kind === "plugin" &&
    isChatCardPluginInteraction(
      activeInteraction.origin.pluginId,
      activeInteraction.origin.rendererId,
    );
  const hasBlockingInteraction =
    activeInteraction !== null && !interactionInChat;

  const isQueuePending =
    createQueuedMessage.isPending ||
    queueActions.queuedMessageActionPending ||
    shortcutSending;
  const isSubmitting =
    sendMessage.isPending || createQueuedMessage.isPending || shortcutSending;
  const isComposerBusy = moving || shortcutSending;

  const submitMode = useMemo<FollowUpSubmitMode>(
    () =>
      buildFollowUpSubmitMode({
        hasPendingInteraction: hasBlockingInteraction,
        isDefaultExecutionOptionsLoading: exec.isDefaultExecutionOptionsLoading,
        isPendingInteractionsInitialLoading: pendingInteractionsInitialLoading,
        isStopRequested,
        onStop: requestStop,
        runtimeDisplayStatus: runtimeStatus,
      }),
    [
      exec.isDefaultExecutionOptionsLoading,
      hasBlockingInteraction,
      isStopRequested,
      pendingInteractionsInitialLoading,
      requestStop,
      runtimeStatus,
    ],
  );

  const followUpSelection = useMemo<FollowUpExecutionSelection>(() => {
    if (!exec.hasConcreteDefaults) return null;
    return {
      model: exec.effectiveSelectedModel,
      supportsServiceTier: exec.creation.supportsServiceTier,
      serviceTier: exec.serviceTier,
      reasoningLevel: exec.followUpReasoningLevel,
      permissionMode: exec.creation.permissionMode,
      executionInputSources: exec.creation.executionInputSources,
    };
  }, [
    exec.creation.executionInputSources,
    exec.creation.permissionMode,
    exec.creation.supportsServiceTier,
    exec.effectiveSelectedModel,
    exec.followUpReasoningLevel,
    exec.hasConcreteDefaults,
    exec.serviceTier,
  ]);

  const stripStaleReasoning = useCallback(
    <
      T extends {
        reasoningLevel?: ReasoningLevel;
        executionInputSources?: typeof exec.creation.executionInputSources;
      },
    >(
      req: T | null,
    ): T | null => {
      if (!req || !exec.omitInheritedReasoningDuringLocalSwitch) return req;
      const {
        reasoningLevel: _drop,
        executionInputSources: sources,
        ...rest
      } = req;
      if (!sources || sources.reasoningLevel === undefined) return rest as T;
      const { reasoningLevel: _dropSrc, ...kept } = sources;
      return { ...rest, executionInputSources: kept } as T;
    },
    [exec.omitInheritedReasoningDuringLocalSwitch],
  );

  const sendCloud = useCallback(
    (steer: boolean) =>
      submitCloudDraft({
        threadId: thread.id,
        threadStatus: thread.status,
        displayStatus: runtimeStatus,
        cloudModel: exec.cloudModel,
        cloudReasoning: exec.cloudReasoning,
        steer,
        remoteMac,
        movingToLocal,
        promptDraft: drafts.promptDraft,
        checkUncensoredBeforeSubmit: exec.uncensored.checkBeforeSubmit,
        sendMessage,
        stopMutate: stopThread.mutate,
        dismissFailures: uploads.dismissBottomAttachmentFailures,
      }),
    [
      drafts.promptDraft,
      exec.cloudModel,
      exec.cloudReasoning,
      exec.uncensored.checkBeforeSubmit,
      movingToLocal,
      remoteMac,
      runtimeStatus,
      sendMessage,
      stopThread.mutate,
      thread.id,
      thread.status,
      uploads.dismissBottomAttachmentFailures,
    ],
  );

  // Reads stored draft so voice submissions still work after navigating away.
  const handleSend = useCallback(async (): Promise<boolean> => {
    if (isCloud) return sendCloud(false);
    if (exec.localAuthBlockedReason !== null) return false;
    const draft = drafts.promptDraft.getCurrent();
    const draftEdits = withDraftEdits(thread.id, promptDraftToInput(draft));
    const queuing = shouldQueueFollowUpMessage(runtimeStatus);
    if (
      draftEdits.input.length === 0 ||
      (!queuing && exec.isDefaultExecutionOptionsLoading)
    ) {
      return false;
    }

    const preStopGen = getThreadStopGen(thread.id);
    if (!(await exec.uncensored.checkBeforeSubmit())) return false;
    if (getThreadStopGen(thread.id) > preStopGen) return false;

    const cleared = drafts.promptDraft.clearIfCurrentMatches(draft);
    uploads.dismissBottomAttachmentFailures();

    let committed = false;
    try {
      if (queuing) {
        const req = stripStaleReasoning(
          buildCreateQueuedFollowUpRequest({
            threadId: thread.id,
            input: draftEdits.input,
            execution: followUpSelection,
          }),
        );
        if (req) {
          draftEdits.commit();
          committed = true;
          await trackThreadQueueWrite(
            thread.id,
            createQueuedMessage.mutateAsync(req),
          );
        }
      } else {
        const req = stripStaleReasoning(
          buildAutoFollowUpRequest({
            threadId: thread.id,
            input: draftEdits.input,
            execution: followUpSelection,
          }),
        );
        if (req) {
          draftEdits.commit();
          committed = true;
          await trackThreadSend(
            thread.id,
            sendMessage.mutateAsync(req),
            stopThread.mutate,
          );
        }
      }
      return true;
    } catch (error) {
      if (committed) draftEdits.rollback();
      drafts.promptDraft.restoreFailedSend(draft, {
        cleared,
        refused: isDefiniteRejection(error),
      });
      showMutationErrorToast({
        error,
        fallbackMessage: queuing
          ? "Failed to queue message"
          : "Failed to send message",
        lifecycleOperation: queuing ? "queue_message" : "send_message",
      });
      return false;
    }
  }, [
    createQueuedMessage,
    drafts.promptDraft,
    exec.isDefaultExecutionOptionsLoading,
    exec.localAuthBlockedReason,
    exec.uncensored,
    followUpSelection,
    isCloud,
    runtimeStatus,
    sendCloud,
    sendMessage,
    stopThread.mutate,
    stripStaleReasoning,
    thread.id,
    uploads,
  ]);

  const handleHardQueue = useCallback(async () => {
    if (exec.localAuthBlockedReason !== null) return;
    if (isCloud && (!exec.cloudModel || movingToLocal)) return;
    if (isCloud && !(await exec.uncensored.checkBeforeSubmit())) return;
    const draft = drafts.currentPromptDraft;
    const draftEdits = withDraftEdits(thread.id, drafts.currentPromptDraftInput);
    const req =
      isCloud && exec.cloudModel
        ? draftEdits.input.length === 0
          ? null
          : {
              id: thread.id,
              input: draftEdits.input,
              model: exec.cloudModel,
              reasoningLevel: exec.cloudReasoning,
              permissionMode: "full" as const,
            }
        : stripStaleReasoning(
            buildCreateQueuedFollowUpRequest({
              threadId: thread.id,
              input: draftEdits.input,
              execution: followUpSelection,
            }),
          );
    if (!req) return;
    const cleared = drafts.promptDraft.clearIfCurrentMatches(draft);
    draftEdits.commit();
    uploads.dismissBottomAttachmentFailures();
    try {
      await trackThreadQueueWrite(
        thread.id,
        createQueuedMessage.mutateAsync({ ...req, hardQueue: true }),
      );
    } catch (error) {
      draftEdits.rollback();
      drafts.promptDraft.restoreFailedSend(draft, {
        cleared,
        refused: isDefiniteRejection(error),
      });
      showMutationErrorToast({
        error,
        fallbackMessage: "Failed to queue message",
        lifecycleOperation: "queue_message",
      });
    }
  }, [
    createQueuedMessage,
    drafts.currentPromptDraft,
    drafts.currentPromptDraftInput,
    drafts.promptDraft,
    exec.cloudModel,
    exec.cloudReasoning,
    exec.localAuthBlockedReason,
    exec.uncensored,
    followUpSelection,
    isCloud,
    movingToLocal,
    stripStaleReasoning,
    thread.id,
    uploads,
  ]);

  const canModifierSubmit = canSubmitFollowUpShortcut({
    hasPromptDraftInput: drafts.currentPromptDraftInput.length > 0,
    isFollowUpSubmitting: isComposerBusy,
    isQueueMutationPending: isQueuePending,
    queuedMessageCount: queuedMessages.length,
    runtimeDisplayStatus: runtimeStatus,
    submitModeKind: submitMode.kind,
  });

  const handleModifierSubmit = useCallback(async () => {
    if (!canModifierSubmit || exec.localAuthBlockedReason !== null) return;
    if (isCloud && drafts.currentPromptDraftInput.length > 0) {
      await sendCloud(true);
      return;
    }
    const draft = drafts.currentPromptDraft;
    const draftEdits = withDraftEdits(thread.id, drafts.currentPromptDraftInput);
    const shortcut = buildFollowUpShortcutRequest({
      execution: followUpSelection,
      input: draftEdits.input,
      queuedMessages: queuedRef.current,
      threadId: thread.id,
    });
    if (!shortcut) return;

    if (shortcut.kind === "draft") {
      const cleared = drafts.promptDraft.clearIfCurrentMatches(draft);
      draftEdits.commit();
      uploads.dismissBottomAttachmentFailures();
      setShortcutSending(true);
      const req = stripStaleReasoning(shortcut.request);
      const task = req
        ? trackThreadSend(
            thread.id,
            sendMessage.mutateAsync(req),
            stopThread.mutate,
          )
        : Promise.resolve();
      await task
        .catch((error) => {
          draftEdits.rollback();
          drafts.promptDraft.restoreFailedSend(draft, {
            cleared,
            refused: isDefiniteRejection(error),
          });
          showMutationErrorToast({
            error,
            fallbackMessage: "Failed to send message",
            lifecycleOperation: "send_message",
          });
        })
        .finally(() => {
          setShortcutSending(false);
        });
      return;
    }

    const headId = shortcut.request.queuedMessageId;
    if (queuedRef.current[0]?.id !== headId) return;
    setShortcutSending(true);
    await queueActions
      .sendQueuedMessageById({
        guard: "current-head",
        messageId: headId,
        mode: shortcut.request.mode,
      })
      .finally(() => {
        setShortcutSending(false);
      });
  }, [
    canModifierSubmit,
    drafts.currentPromptDraft,
    drafts.currentPromptDraftInput,
    drafts.promptDraft,
    exec.localAuthBlockedReason,
    followUpSelection,
    isCloud,
    queueActions,
    queuedRef,
    sendCloud,
    sendMessage,
    stopThread.mutate,
    stripStaleReasoning,
    thread.id,
    uploads,
  ]);

  // Programmatic plugin composer submission.
  const programmaticSubmitRef = useRef<
    (
      opts: ExperimentalComposerSubmitOptions,
      pluginSubmission: SendMessageRequest["pluginSubmission"],
    ) => Promise<void>
  >(async () => {});
  const submitProgrammatically = useCallback(
    async (
      opts: ExperimentalComposerSubmitOptions,
      pluginSubmission: SendMessageRequest["pluginSubmission"],
    ) => {
      if (moving) throw new Error("Wait for Teleport to finish.");
      if (exec.localAuthBlockedReason !== null) {
        throw new Error(exec.localAuthBlockedReason);
      }
      if (exec.isDefaultExecutionOptionsLoading) {
        throw new Error("This thread's execution settings are still loading.");
      }
      const draft = drafts.promptDraft.getCurrent();
      const draftEdits = withDraftEdits(thread.id, promptDraftToInput(draft));
      const req = stripStaleReasoning(
        buildAutoFollowUpRequest({
          threadId: thread.id,
          input: draftEdits.input,
          execution: followUpSelection,
        }),
      );
      if (!req) throw new Error("Type a message before submitting it.");
      const cleared = drafts.promptDraft.clearIfCurrentMatches(draft);
      draftEdits.commit();
      uploads.dismissBottomAttachmentFailures();
      const payload = {
        ...req,
        ...(opts.sendAt !== undefined ? { sendAt: opts.sendAt } : {}),
        ...(pluginSubmission !== undefined ? { pluginSubmission } : {}),
      };
      try {
        await trackThreadSend(
          thread.id,
          sendMessage.mutateAsync(payload),
          stopThread.mutate,
        );
      } catch (error) {
        draftEdits.rollback();
        if (cleared) {
          drafts.promptDraft.restoreFailedSend(draft, {
            cleared: true,
            refused: isDefiniteRejection(error),
          });
        }
        throw new Error(
          getMutationErrorMessage({
            error,
            fallbackMessage: "Failed to submit message",
            lifecycleOperation: "send_message",
          }),
        );
      }
    },
    [
      drafts.promptDraft,
      exec.isDefaultExecutionOptionsLoading,
      exec.localAuthBlockedReason,
      followUpSelection,
      moving,
      sendMessage,
      stopThread.mutate,
      stripStaleReasoning,
      thread.id,
      uploads,
    ],
  );
  useEffect(() => {
    programmaticSubmitRef.current = submitProgrammatically;
  }, [submitProgrammatically]);

  // Slash commands (/copy, /teleport) and Cloud wake on typing.
  const runCopy = useCopyCommand(
    thread.id,
    drafts.promptDraft.clearIfCurrentMatches,
  );
  const { ask, popup: confirmPopup } = useConfirm();
  const toLocalOneWay = oneWayToLocal(thread);
  const runTeleport = useCallback(
    (draft: PromptDraftState): boolean => {
      if (draft.text.trim() !== "/teleport" || draft.attachments.length > 0) {
        return false;
      }
      if (isDirector) {
        appToast.error(DIRECTOR_TELEPORT_MESSAGE);
        return true;
      }
      const go = canTeleportLocal
        ? startTeleportLocal
        : canTeleport
          ? startTeleport
          : null;
      if (!go) return false;
      const run = () => {
        drafts.promptDraft.clearIfCurrentMatches(draft);
        go();
      };
      // Same one-way warning as the menu; cancelling keeps the draft (#4395).
      if (canTeleportLocal && toLocalOneWay) {
        void ask({
          title: "Move this thread to Local?",
          description: CURSOR_ONE_WAY,
          confirmLabel: "Teleport",
          confirmVariant: "default",
        }).then((yes) => {
          if (yes) run();
        });
      } else {
        run();
      }
      return true;
    },
    [
      ask,
      canTeleport,
      canTeleportLocal,
      drafts.promptDraft,
      isDirector,
      startTeleport,
      startTeleportLocal,
      toLocalOneWay,
    ],
  );

  const wakeCloud = useCloudThreadWake(
    thread.id,
    isCloud && isVisible,
    Boolean(
      (exec.cloudState.data?.waiting || exec.cloudState.data?.restore) &&
        !exec.cloudState.data?.waking,
    ),
  );
  const onBottomMessageChange = useCallback<
    FollowUpComposerProps["onChangeMessage"]
  >(
    (text, mentions) => {
      drafts.promptDraft.setTextAndMentions(text, mentions);
      if (text.trim()) wakeCloud("typing");
    },
    [drafts.promptDraft, wakeCloud],
  );

  // Pull request "Fix checks" / "Address review" action.
  const handlePullRequestFix = useCallback(
    async (text: string) => {
      if (isCloud && (!exec.cloudModel || movingToLocal)) return;
      if (!isCloud && exec.localAuthBlockedReason !== null) return;
      const input: PromptInput[] = [{ type: "text", text, mentions: [] }];
      const queuing = shouldQueueFollowUpMessage(runtimeStatus);
      try {
        if (isCloud) {
          const sendPromise = sendMessage.mutateAsync({
            id: thread.id,
            input,
            model: exec.cloudModel!,
            reasoningLevel: exec.cloudReasoning,
            permissionMode: "full",
            mode: "queue-if-active",
            requestId: crypto.randomUUID(),
          });
          const tracked = trackThreadSend(
            thread.id,
            sendPromise,
            stopThread.mutate,
          );
          if (queuing) {
            await trackThreadQueueWrite(thread.id, tracked);
          } else {
            await tracked;
          }
        } else if (queuing) {
          const req = stripStaleReasoning(
            buildCreateQueuedFollowUpRequest({
              threadId: thread.id,
              input,
              execution: followUpSelection,
            }),
          );
          if (req) {
            await trackThreadQueueWrite(
              thread.id,
              createQueuedMessage.mutateAsync(req),
            );
          }
        } else {
          const req = stripStaleReasoning(
            buildAutoFollowUpRequest({
              threadId: thread.id,
              input,
              execution: followUpSelection,
            }),
          );
          if (req) {
            await trackThreadSend(
              thread.id,
              sendMessage.mutateAsync(req),
              stopThread.mutate,
            );
          }
        }
      } catch (error) {
        showMutationErrorToast({
          error,
          fallbackMessage: queuing
            ? "Failed to queue message"
            : "Failed to send message",
          lifecycleOperation: queuing ? "queue_message" : "send_message",
        });
      }
    },
    [
      createQueuedMessage,
      exec.cloudModel,
      exec.cloudReasoning,
      exec.localAuthBlockedReason,
      followUpSelection,
      isCloud,
      movingToLocal,
      runtimeStatus,
      sendMessage,
      stopThread.mutate,
      stripStaleReasoning,
      thread.id,
    ],
  );

  // Context window actions (compact, fresh thread, Codex window size).
  const freshThread = useFreshThread({
    thread,
    providerId: exec.pendingSwitch?.providerId ?? thread.providerId,
    execution: followUpSelection,
  });
  const canCompact = isCloud
    ? cloudFeatureSupported(exec.cloudConnection.data, thread.providerId, "compact")
    : exec.creation.providers.find((p) => p.id === thread.providerId)
        ?.capabilities.supportsManualCompaction === true;
  // A hidden thread (the Director, a side chat) would come back as a normal one.
  const canFresh =
    thread.visibility === "visible" &&
    thread.parentThreadId === null &&
    (isCloud || onCreateNewThreadInEnvironment !== undefined);
  const isCodex = thread.providerId === "codex";
  const generalSettings = useSystemConfig({ enabled: isCodex }).data
    ?.generalSettings;
  const updateSettings = useUpdateGeneralSettings();
  const contextWindowActions = useMemo<ThreadContextWindowActions | undefined>(
    () =>
      shouldHideComposer || moving
        ? undefined
        : {
            codexWindow:
              isCodex && generalSettings
                ? {
                    value: generalSettings.codexContextWindow,
                    hint: isCloud
                      ? "New Cloud threads, and Local threads from the next turn. This one keeps its window."
                      : "Local threads from the next turn, and new Cloud threads.",
                    disabled: updateSettings.isPending,
                    onChange: (next) =>
                      updateSettings.mutate({
                        ...generalSettings,
                        codexContextWindow: next,
                      }),
                  }
                : undefined,
            onCompact: canCompact
              ? () => compactThread.mutate(thread.id)
              : undefined,
            onFreshThread: canFresh ? () => void freshThread.start() : undefined,
            pending: compactThread.isPending
              ? "compact"
              : freshThread.isPending
                ? "fresh"
                : null,
            working: thread.status !== "idle" && thread.status !== "error",
          },
    [
      canCompact,
      canFresh,
      compactThread,
      freshThread,
      generalSettings,
      isCloud,
      isCodex,
      moving,
      shouldHideComposer,
      thread.id,
      thread.status,
      updateSettings,
    ],
  );

  // Plugin composer host publishing (bottom vs active queued edit).
  const normalPluginHost = useMemo<PluginComposerHost>(
    () => ({
      scope: { kind: "thread", threadId: thread.id },
      textEffectKey: drafts.promptDraft.storageKey,
      getCurrent: drafts.promptDraft.getCurrent,
      subscribeDraft: drafts.promptDraft.subscribe,
      setDraft: drafts.promptDraft.setDraft,
      focus: () => setBottomFocusNonce((n) => n + 1),
      attachFiles: handleAttachBottomFiles,
      submit: (opts, sub) => programmaticSubmitRef.current(opts, sub),
    }),
    [drafts.promptDraft, handleAttachBottomFiles, thread.id],
  );

  const activeQueued = inlineEdit.inlineEditingQueuedMessage;
  const subscribeQueuedDraft = useComposerHostDraftNotifier(
    activeQueued?.draft ?? null,
  );
  const queuedPluginHost = useMemo<PluginComposerHost | null>(() => {
    if (!activeQueued) return null;
    const { editSessionId, queuedMessageId } = activeQueued;
    const matches = (
      cur: typeof activeQueued | null,
    ): cur is typeof activeQueued =>
      cur?.editSessionId === editSessionId &&
      cur.queuedMessageId === queuedMessageId;
    const getCurrent = () => {
      const cur = inlineEdit.inlineEditingQueuedMessageRef.current;
      return matches(cur) ? cur.draft : CLOSED_DRAFT;
    };
    return {
      scope: { kind: "queued-message", threadId: thread.id, queuedMessageId },
      textEffectKey: `queued-message:${thread.id}:${queuedMessageId}:${editSessionId}`,
      getCurrent,
      subscribeDraft: subscribeQueuedDraft,
      setDraft: (draft) => {
        const cur = inlineEdit.inlineEditingQueuedMessageRef.current;
        if (matches(cur)) inlineEdit.commitInlineQueuedMessage({ ...cur, draft });
      },
      isOpen: () => getCurrent() !== CLOSED_DRAFT,
      focus: () => setEditFocusNonce((n) => n + 1),
      attachFiles: handleAttachInlineFiles,
    };
  }, [
    activeQueued,
    handleAttachInlineFiles,
    inlineEdit,
    subscribeQueuedDraft,
    thread.id,
  ]);

  usePublishPluginComposerHost(
    queuedPluginHost && activeQueued ? queuedPluginHost : normalPluginHost,
    hasBlockingInteraction ? null : normalPluginHost,
  );

  const promptTextEffects = useComposerTextEffects(drafts.promptDraft.storageKey);
  const queuedTextEffects = useComposerTextEffects(
    queuedPluginHost?.textEffectKey ?? null,
  );
  const sentTextEffects = useComposerTextEffects(
    sentMessageEdit
      ? `sent-message:${thread.id}:${sentMessageEdit.operationId}`
      : null,
  );

  // Placeholders, history, suggestions, voice targets.
  const placeholderStatus = isStopRequested
    ? "stopping"
    : providerAuthFailed && runtimeStatus === "error"
      ? "idle"
      : runtimeStatus;
  const promptPlaceholder = getFollowUpPromptPlaceholder(placeholderStatus);
  const compactPlaceholder =
    getCompactFollowUpPromptPlaceholder(placeholderStatus);
  const placeholderHint = getFollowUpPromptPlaceholderHint(placeholderStatus);

  const historyEnabled = usePromptHistoryEnabled();
  const { data: historyEntries = [] } = useThreadPromptHistory(thread.id, {
    enabled: isVisible && historyEnabled,
  });
  const historyDrafts = useMemo(
    () => promptHistoryEntriesToDrafts(historyEntries),
    [historyEntries],
  );
  const promptSuggestion = usePromptSuggestion(
    thread.id,
    isVisible &&
      isFocused &&
      runtimeStatus === "idle" &&
      !isStopRequested &&
      promptSuggestionTurnKey !== null &&
      drafts.currentPromptDraft.text.trim() === "",
    promptSuggestionTurnKey ?? thread.updatedAt,
  );
  const onGhostEvent = useCallback(
    (action: PromptSuggestionAction) =>
      reportPromptSuggestion(thread.id, action),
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
  const bottomVoiceTarget = useMemo(
    () => ({ ...inlineVoiceTarget, inline: false, send: handleSend }),
    [handleSend, inlineVoiceTarget],
  );

  // Inline queued-message editor.
  const inlineExecConfig = useQueuedInlineExecutionConfig(
    exec.compactExecutionConfig,
    activeQueued,
  );
  const queuedEditor = useMemo<QueuedMessageInlineEditor | undefined>(() => {
    if (!activeQueued || !inlineExecConfig || !queuedPluginHost) {
      return undefined;
    }
    return {
      queuedMessageId: activeQueued.queuedMessageId,
      queuedMessageIndex: activeQueued.queuedMessageIndex,
      onDismiss: inlineEdit.dismissInlineQueuedMessageEditor,
      content: (
        <InlineDraftComposer
          attachments={{
            items: drafts.activeComposerDraft.attachments,
            projectId,
            isAttaching: uploads.isAttachingInlineFiles,
            failures: uploads.inlineAttachmentFailures,
            onDismissFailure: uploads.dismissInlineAttachmentFailures,
            onAttachFiles: uploads.handleAttachInlineFiles,
            onRemove: drafts.removeActiveComposerAttachment,
          }}
          canModifierSubmit={
            drafts.activeComposerDraftInput.length > 0 &&
            !queueActions.isUpdateQueuedMessagePending
          }
          collapseResetKey={`queued-message:${activeQueued.queuedMessageId}`}
          compactPromptPlaceholder={compactPlaceholder}
          composerId={`${COMPOSER_ID}-queued-${activeQueued.queuedMessageId}`}
          draft={drafts.activeComposerDraft}
          execution={inlineExecConfig}
          hideExecutionControls
          focusEndKey={`${activeQueued.editSessionId}:${editFocusNonce}`}
          historyResetKey={`${thread.id}:${activeQueued.editSessionId}`}
          isSubmitting={queueActions.isUpdateQueuedMessagePending}
          onChangeMessage={drafts.handleChangeMessage}
          onSelectHistoryEntry={drafts.setActiveComposerDraft}
          permission={{
            ...exec.bottomPermissionConfig,
            value: activeQueued.permissionMode,
          }}
          pluginComposerHost={queuedPluginHost}
          promptActions={inlineTypeahead.promptActions}
          promptPlaceholder={promptPlaceholder}
          submit={() => void queueActions.handleSaveInlineQueuedMessage()}
          submitMode={{ kind: "ready" }}
          textEffects={queuedTextEffects}
          threadRuntimeDisplayStatus={runtimeStatus}
          typeahead={inlineTypeahead.typeaheadConfig}
          voiceTarget={inlineVoiceTarget}
        />
      ),
    };
  }, [
    activeQueued,
    compactPlaceholder,
    drafts,
    editFocusNonce,
    exec.bottomPermissionConfig,
    inlineEdit.dismissInlineQueuedMessageEditor,
    inlineExecConfig,
    inlineTypeahead.promptActions,
    inlineTypeahead.typeaheadConfig,
    inlineVoiceTarget,
    projectId,
    promptPlaceholder,
    queueActions,
    queuedPluginHost,
    queuedTextEffects,
    runtimeStatus,
    thread.id,
    uploads,
  ]);

  // Inline sent-message editor portal.
  const subscribeSentDraft = useComposerHostDraftNotifier(
    sentMessageEdit?.draft ?? null,
  );
  const [sentReasoningOverride, setSentReasoningOverride] = useState<{
    opId: string;
    level: ReasoningLevel;
  } | null>(null);
  const sentSelection = useMemo<FollowUpExecutionSelection>(() => {
    const base = isCloud
      ? exec.cloudState.data && {
          model: exec.cloudState.data.model,
          reasoningLevel: exec.cloudReasoning,
          permissionMode: "full" as const,
          serviceTier: exec.cloudFastSupported
            ? exec.serviceTier
            : ("default" as const),
          supportsServiceTier: exec.cloudFastSupported,
          executionInputSources: {},
        }
      : followUpSelection;
    if (!base) return null;
    if (
      !sentReasoningOverride ||
      sentReasoningOverride.opId !== sentMessageEdit?.operationId
    ) {
      return base;
    }
    return {
      ...base,
      reasoningLevel: sentReasoningOverride.level,
      executionInputSources: {
        ...base.executionInputSources,
        reasoningLevel: "explicit",
      },
    };
  }, [
    exec.cloudFastSupported,
    exec.cloudReasoning,
    exec.cloudState.data,
    exec.serviceTier,
    followUpSelection,
    isCloud,
    sentMessageEdit?.operationId,
    sentReasoningOverride,
  ]);
  const sentInput = useMemo(
    () => (sentMessageEdit ? promptDraftToInput(sentMessageEdit.draft) : []),
    [sentMessageEdit],
  );
  const canSubmitSentEdit =
    sentMessageEdit !== undefined &&
    sentSelection !== null &&
    sentInput.length > 0 &&
    submitMode.kind !== "blocked" &&
    !shouldHideComposer &&
    !exec.isDefaultExecutionOptionsLoading &&
    !sentUploads.isAttachingFiles &&
    !isSubmitting &&
    !exec.isExecutionUpdatePending &&
    !isQueuePending &&
    !sentMessageEdit.isSubmitting &&
    canEditWithQueueAndBackground({
      isCloud,
      providerId: thread.providerId,
      queuedMessages: queuedQuery.data ?? EMPTY_QUEUE,
      activeBackgroundAgentCount,
      activeWorkflowCount: activeWorkflows.length,
      activeBackgroundCommandCount: activeBackgroundCommands.length,
    });

  const sentPluginHost = useMemo<PluginComposerHost | null>(() => {
    if (!sentMessageEdit) return null;
    const opId = sentMessageEdit.operationId;
    const getCurrent = () => sentMessageEdit.draft;
    return {
      scope: { kind: "thread", threadId: thread.id },
      textEffectKey: `sent-message:${thread.id}:${opId}`,
      getCurrent,
      subscribeDraft: subscribeSentDraft,
      setDraft: (next) => {
        sentMessageEdit.updateDraft(() => next);
      },
      isOpen: () => true,
      focus: () => setEditFocusNonce((n) => n + 1),
    };
  }, [sentMessageEdit, subscribeSentDraft, thread.id]);

  const sentEditorPortal =
    sentMessageEdit?.hostElement && sentPluginHost
      ? createPortal(
          <InlineMessageEditorFrame
            cancelLabel="Stop editing sent message"
            label="Editing message"
            onCancel={sentMessageEdit.onCancel}
            variant="cap"
          >
            <InlineDraftComposer
              attachments={{
                items: sentMessageEdit.draft.attachments,
                projectId,
                isAttaching: sentUploads.isAttachingFiles,
                failures: sentUploads.attachmentFailures,
                onDismissFailure: sentUploads.dismissAttachmentFailures,
                onAttachFiles: sentUploads.handleAttachFiles,
                onRemove: (path) =>
                  sentMessageEdit.updateDraft((cur) => ({
                    ...cur,
                    attachments: cur.attachments.filter(
                      (item) => item.path !== path,
                    ),
                  })),
              }}
              canModifierSubmit={canSubmitSentEdit}
              collapseResetKey={`sent-message:${sentMessageEdit.operationId}`}
              compactPromptPlaceholder="Edit message"
              composerId={`${COMPOSER_ID}-sent-${sentMessageEdit.operationId}`}
              draft={sentMessageEdit.draft}
              execution={{
                ...exec.compactExecutionConfig,
                lockModelSelection: true,
                disabled: sentMessageEdit.isSubmitting,
                provider: {
                  ...exec.compactExecutionConfig.provider,
                  hasMultiple: false,
                },
                model: {
                  ...exec.compactExecutionConfig.model,
                  active: sentSelection ? { model: sentSelection.model } : null,
                  selected:
                    sentSelection?.model ??
                    exec.compactExecutionConfig.model.selected,
                  isLoading: isCloud
                    ? !exec.cloudState.data
                    : exec.compactExecutionConfig.model.isLoading,
                  loadFailed: isCloud
                    ? false
                    : exec.compactExecutionConfig.model.loadFailed,
                  loadError: isCloud
                    ? null
                    : exec.compactExecutionConfig.model.loadError,
                },
                reasoning: {
                  value:
                    sentSelection?.reasoningLevel ??
                    exec.creation.reasoningLevel,
                  options: isCloud
                    ? exec.cloudFollowUpReasoningOptions
                    : exec.creation.reasoningOptions,
                  onChange: (level) =>
                    setSentReasoningOverride({
                      opId: sentMessageEdit.operationId,
                      level,
                    }),
                },
                ...(exec.compactExecutionConfig.serviceTier
                  ? {
                      serviceTier: {
                        ...exec.compactExecutionConfig.serviceTier,
                        supported: false,
                      },
                    }
                  : {}),
              }}
              executionReadOnly={false}
              focusEndKey={`${sentMessageEdit.operationId}:${editFocusNonce}`}
              historyResetKey={`${thread.id}:${sentMessageEdit.operationId}`}
              isSubmitting={sentMessageEdit.isSubmitting}
              onChangeMessage={(text, mentions) =>
                sentMessageEdit.updateDraft((cur) => ({
                  ...cur,
                  text,
                  mentions,
                }))
              }
              onEscape={sentMessageEdit.onCancel}
              onSelectHistoryEntry={(next) =>
                sentMessageEdit.updateDraft(() => next)
              }
              permission={{
                ...exec.bottomPermissionConfig,
                value: sentSelection?.permissionMode,
                supported: !isCloud && exec.bottomPermissionConfig.supported,
              }}
              pluginComposerHost={sentPluginHost}
              promptActions={inlineTypeahead.promptActions}
              promptPlaceholder="Edit message"
              submit={() => {
                if (canSubmitSentEdit && sentSelection) {
                  sentMessageEdit.onSubmit({
                    execution: sentSelection,
                    input: sentInput,
                  });
                }
              }}
              submitMode={
                canSubmitSentEdit || sentInput.length === 0
                  ? { kind: "ready" }
                  : submitMode.kind === "blocked"
                    ? submitMode
                    : { kind: "blocked", reason: "unavailable" }
              }
              submitTitle="Submit edit (Enter)"
              suppressPluginComposerCustomizations
              textEffects={sentTextEffects}
              threadRuntimeDisplayStatus={runtimeStatus}
              typeahead={inlineTypeahead.typeaheadConfig}
              voiceTarget={inlineVoiceTarget}
            />
          </InlineMessageEditorFrame>,
          sentMessageEdit.hostElement,
        )
      : null;

  // Stack cards & banner expand state.
  const [expandedBanner, setExpandedBanner] =
    useState<ThreadPromptContextBannerExpandedSection | null>(null);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [modeExpanded, setModeExpanded] = useState(false);
  const [bgExpanded, setBgExpanded] = useState(false);
  const [expandedWorkflows, setExpandedWorkflows] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const toggleBanner = useCallback(
    (section: ThreadPromptContextBannerExpandedSection | null) => {
      const next = expandedBanner === section ? null : section;
      setExpandedBanner(next);
      if (next === "git") {
        const envId =
          !thread.environmentId && isCloud
            ? cloudGitEnvironmentId(thread.id)
            : thread.environmentId;
        if (envId) {
          invalidateEnvironmentWorkspaceStateQueries({
            environmentId: envId,
            queryClient,
          });
        }
      }
    },
    [expandedBanner, isCloud, queryClient, thread.environmentId, thread.id],
  );

  const projectName = useProjectDisplayName(
    thread.projectId === PERSONAL_PROJECT_ID ? undefined : thread.projectId,
  );
  const backgroundAgents = useMemo(
    () =>
      activeBackgroundCommands.filter(
        (row) => !isBackgroundCommandTaskType(row.taskType),
      ),
    [activeBackgroundCommands],
  );

  const environmentSummary =
    isCloud || thread.environmentId !== null ? (
      <ThreadEnvironmentSummary
        projectName={projectName}
        environmentLabel={
          moving ? "Teleporting" : isCloud ? cloudPlace : environmentLabel
        }
        environmentCompactLabel={
          moving ? "Teleporting" : isCloud ? cloudPlace : environmentCompactLabel
        }
        environmentHost={isCloud ? undefined : environmentHost}
        environmentIcon={
          movingToLocal
            ? "Loading"
            : teleporting
              ? "Laptop"
              : isCloud
                ? onVps
                  ? "Server"
                  : "Cloud"
                : environmentIcon
        }
        environmentProviderName={isCloud ? cloudPlace : environmentProviderName}
        environmentMachineProvider={
          isCloud ? undefined : environmentMachineProvider
        }
        environmentCheckout={isCloud ? cloudCheckout : environmentCheckout}
        onCreateNewThreadInEnvironment={
          isCloud ? undefined : onCreateNewThreadInEnvironment
        }
        onTeleportToCloud={canTeleport ? startTeleport : undefined}
        onTeleportToLocal={canTeleportLocal ? startTeleportLocal : undefined}
        teleportToLocalLabel={teleportLocalLabel(thread)}
      />
    ) : null;

  const pullRequestSection: ThreadPromptPullRequestSection | null = pullRequest
    ? {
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
      }
    : null;

  const childBanners = childPendingInteractions.map((item) => (
    <ThreadPendingInteractionBanner
      key={item.interaction.id}
      interaction={item.interaction}
      sourceThread={{ href: item.href, title: item.childTitle }}
      threadId={item.childThreadId}
    />
  ));
  const modeCard = (
    <ThreadPromptModeCard
      activePromptMode={activePromptMode}
      isExitPending={cancelPlan.isPending}
      isExpanded={modeExpanded}
      onExitPlanMode={() => cancelPlan.mutate(thread.id)}
      onToggle={() => setModeExpanded((v) => !v)}
    />
  );
  const goalCard = (
    <ThreadGoalCard
      goal={goal}
      isClearPending={clearGoal.isPending}
      isStatusPending={setGoalStatus.isPending}
      isExpanded={goalExpanded}
      onClearGoal={() => clearGoal.mutate(thread.id)}
      onSetGoalStatus={(status) =>
        setGoalStatus.mutate({ threadId: thread.id, status })
      }
      onToggle={() => setGoalExpanded((v) => !v)}
    />
  );

  // "Review with GPT-6.3 Astra" (docs/scopes/review-offers.md). Skip if a review is already queued.
  const canOfferReview =
    isVisible &&
    thread.parentThreadId === null &&
    (runtimeStatus === "idle" || runtimeStatus === "active") &&
    !shouldHideComposer &&
    !isStopRequested &&
    !moving &&
    !exec.macOff &&
    !activeInteraction &&
    (!isCloud || exec.cloudState.data?.awake === true) &&
    !queuedMessages.some(({ content }) =>
      asksForReview(formatQueuedMessagePreview(content, { truncate: false })),
    );

  const pendingNode =
    activeInteraction && !shouldHideComposer ? (
      <ThreadPendingInteractionBanner
        interaction={activeInteraction}
        threadId={thread.id}
      />
    ) : null;

  const promptStack = (
    <>
      {childBanners}
      {activeWorkflows.map((wf) => (
        <ThreadWorkflowCard
          key={wf.id}
          workflow={wf}
          isExpanded={expandedWorkflows.has(wf.id)}
          onToggle={() =>
            setExpandedWorkflows((cur) => {
              const next = new Set(cur);
              if (!next.delete(wf.id)) next.add(wf.id);
              return next;
            })
          }
        />
      ))}
      {modeCard}
      {goalCard}
      <ThreadTodoCard
        pendingTodos={shouldHideComposer ? null : pendingTodos}
        isExpanded={todoExpanded}
        onToggle={() => setTodoExpanded((v) => !v)}
      />
      {environmentHostId && !shouldHideComposer && (
        <ThreadMachineStatus hostId={environmentHostId} />
      )}
      <ThreadPromptContextBanner
        archivedSection={
          thread.archivedAt !== null
            ? {
                archivedAt: thread.archivedAt,
                ...(isDirector
                  ? {}
                  : {
                      onUnarchive: () => unarchive.mutate({ id: thread.id }),
                      unarchivePending:
                        unarchive.isPending &&
                        unarchive.variables?.id === thread.id,
                    }),
              }
            : null
        }
        environmentGoneSection={
          environmentGoneStatus ? { status: environmentGoneStatus } : null
        }
        pullRequestSection={pullRequestSection}
        gitSection={
          workspaceChangedFilesSection
            ? {
                changedFiles: workspaceChangedFilesSection,
                mergeBase: contextBannerMergeBase,
                onPromptBannerFileClick: canUseGitUi
                  ? onChangedFileClick
                  : noopFileClick,
              }
            : null
        }
        gitSectionPending={workspaceStatusPending}
        archivedContext={
          thread.archivedAt === null ? null : (
            <>
              <ThreadHarnessSummary providerId={thread.providerId} />
              {environmentSummary}
            </>
          )
        }
        expandedSection={expandedBanner}
        onToggleSection={toggleBanner}
        leading={
          backgroundAgents.length > 0 ? (
            <ThreadBackgroundCommandsCard
              commands={backgroundAgents}
              isExpanded={bgExpanded}
              onToggle={() => setBgExpanded((v) => !v)}
            />
          ) : canOfferReview ? (
            <ReviewOffer
              key={thread.id}
              threadId={thread.id}
              running={runtimeStatus === "active"}
            />
          ) : null
        }
      />
      {modelFallback && (
        <ThreadModelFallbackCard
          key={`${thread.id}:${modelFallback.sourceSeq}`}
          fallback={modelFallback}
          threadId={thread.id}
          queuedMessageCount={Math.max(queuedMessageCount, queuedMessages.length)}
        />
      )}
      {!shouldHideComposer &&
        (queuedPending ? (
          <QueuedMessagesPendingCard queuedMessageCount={queuedMessageCount} />
        ) : (
          <QueuedMessagesList
            attachedToComposer
            queuedMessages={queuedMessages}
            resolveMentionLink={resolveMentionLink}
            attachmentProjectId={projectId}
            inlineEditor={queuedEditor}
            reorderable={
              !isCloud || exec.cloudConnection.data?.queue_reorder === true
            }
            sendAction={steerWhenReady ? "steer-when-ready" : "send-now"}
            sendFirstOnly={isCloud && thread.status !== "active"}
            sendDisabled={
              submitMode.kind === "blocked" ||
              runtimeStatus === "waiting-for-host" ||
              isQueuePending ||
              moving
            }
            actionDisabled={isQueuePending}
            processingMessageId={queueActions.processingQueuedMessage?.id ?? null}
            processingAction={
              queueActions.processingQueuedMessage?.action ?? null
            }
            onSend={(id) =>
              void queueActions.sendQueuedMessageById({
                guard: "exists",
                messageId: id,
                mode: steerWhenReady ? "steer" : "auto",
              })
            }
            onReorder={queueActions.handleReorderQueuedMessage}
            onEdit={inlineEdit.beginEditQueuedMessage}
            onDelete={queueActions.handleDeleteQueuedMessage}
          />
        ))}
    </>
  );

  // One card slot above the input (ADR 20261111-222457): keep in one tree position so CSS moves it without remounting.
  const cardsOnInput = queuedMessages.length === 0 && !queuedPending;
  const remoteDisconnected =
    remoteMac &&
    (macLostAt !== null ||
      exec.cloudState.error instanceof OtherMacUnavailableError);
  const loginRow = isCloud && exec.cloudState.data?.authRequired === true;
  const cloudEnvId = exec.cloudState.data?.cloudEnvironmentId;

  return (
    <PromptDraftContextsContext.Provider
      value={drafts.currentPromptDraft.contexts}
    >
      {sentEditorPortal}
      <FollowUpPromptBox
        id={COMPOSER_ID}
        header={exec.localAuthHeader}
        submitBlockedReason={exec.localAuthBlockedReason}
        threadProviderId={
          isCloud ||
          (exec.creation.modelCatalogIsVerified &&
            exec.creation.selectedProviderId === thread.providerId)
            ? thread.providerId
            : undefined
        }
        cloudShortcutModels={exec.cloudShortcutModels}
        attachments={{
          items: drafts.currentPromptDraft.attachments,
          projectId,
          isAttaching: uploads.isAttachingBottomFiles,
          failures: uploads.bottomAttachmentFailures,
          onDismissFailure: uploads.dismissBottomAttachmentFailures,
          onAttachFiles: uploads.handleAttachBottomFiles,
          onRemove: drafts.promptDraft.removeAttachment,
          tooBig: tooBigFiles.config,
        }}
        stack={
          <>
            {!isCloud && !teleporting && (
              <TeleportCheckCard
                error={teleport.error}
                models={[
                  ...exec.creation.modelOptions,
                  ...exec.creation.moreModelOptions,
                ]}
                reasoning={exec.creation.reasoningLevel}
                usedTokens={contextWindowUsage?.usedTokens ?? null}
                levelsFor={(model) =>
                  cloudReasoningLevels(
                    exec.cloudConnection.data,
                    thread.providerId,
                    model,
                  )
                }
                onTeleport={(choice) => teleport.mutate(choice)}
                onDismiss={teleport.reset}
              />
            )}
            {!shouldHideComposer && (
              <>
                {!isCloud && !teleporting && canTeleport && (
                  <TryCloudCard
                    threadId={thread.id}
                    active={thread.status === "active"}
                    attached={cardsOnInput}
                    onMove={startTeleport}
                  />
                )}
                <SitesCard
                  threadId={thread.id}
                  turn={thread.latestAttentionAt}
                  idle={runtimeStatus === "idle" && !isStopRequested}
                  attached={cardsOnInput}
                />
                <SkillSuggestionCard
                  threadId={thread.id}
                  idle={
                    runtimeStatus === "idle" &&
                    !isStopRequested &&
                    drafts.currentPromptDraft.text.trim() === ""
                  }
                  turnKey={thread.updatedAt}
                  attached={cardsOnInput}
                  onUse={(prompt) => {
                    drafts.promptDraft.setTextAndMentions(prompt, []);
                    void handleSend();
                  }}
                />
                <BuildNextCard
                  working={
                    runtimeStatus === "active" &&
                    !isStopRequested &&
                    !pendingNode
                  }
                  attached={cardsOnInput}
                />
                <StarCard
                  active={thread.status === "active"}
                  attached={cardsOnInput}
                />
                <RatingPill />
                <DesktopUpdateCard attached={cardsOnInput} />
              </>
            )}
            {thread.teleport && !movingToLocal && (
              <TeleportNotice
                thread={thread}
                pendingDelivery={exec.cloudState.data?.pendingDelivery}
                paused={exec.cloudState.data?.paused}
                sending={sendMessage.isPending}
              />
            )}
            {movingToLocal && (
              <TeleportLocalNotice step={thread.teleportLocalStep} />
            )}
            {thread.projectCopy && <ProjectCopyNotice thread={thread} />}
            <CloudStatusNotices
              threadId={thread.id}
              providerId={thread.providerId}
              isCloud={isCloud}
              shouldHide={shouldHideComposer}
              loginRow={loginRow}
              remoteDisconnected={remoteDisconnected}
              teleporting={teleporting}
              movingToLocal={movingToLocal}
              sending={sendMessage.isPending}
              runtimeDisplayStatus={runtimeStatus}
              cloudState={exec.cloudState}
              retryCloudStart={exec.retryCloudStart}
            />
            {isCloud &&
              thread.providerId === "claude-code" &&
              !shouldHideComposer &&
              cloudEnvId !== undefined && (
                <CloudMcpSignInNotice key={cloudEnvId} envId={cloudEnvId} />
              )}
            {!isCloud && !shouldHideComposer && sessionMissing && (
              <MissingSessionNotice
                threadId={thread.id}
                providerId={thread.providerId}
              />
            )}
            {!shouldHideComposer && (
              <FailedMessageNotice storageKey={drafts.promptDraft.storageKey} />
            )}
            {pendingNode && !interactionInChat ? (
              <>
                {childBanners}
                {activePromptMode ? modeCard : null}
                {goal ? goalCard : null}
              </>
            ) : (
              promptStack
            )}
          </>
        }
        pendingInteraction={interactionInChat ? undefined : pendingNode}
        activePromptMode={activePromptMode}
        composer={
          shouldHideComposer || transferredChild
            ? null
            : {
                history: {
                  currentDraft: drafts.currentPromptDraft,
                  entries: historyDrafts,
                  onSelectEntry: drafts.promptDraft.setDraft,
                  resetKey: thread.id,
                },
                isFollowUpSubmitting: isComposerBusy,
                message: drafts.currentPromptDraft.text,
                mentionRanges: drafts.currentPromptDraft.mentions,
                onChangeMessage: onBottomMessageChange,
                onSubmit: () => {
                  if (
                    runCopy(drafts.currentPromptDraft) ||
                    runTeleport(drafts.currentPromptDraft)
                  ) {
                    return;
                  }
                  void handleSend();
                },
                onModifierSubmit: () => {
                  if (
                    runCopy(drafts.currentPromptDraft) ||
                    runTeleport(drafts.currentPromptDraft)
                  ) {
                    return;
                  }
                  void handleModifierSubmit();
                },
                onHardQueueSubmit: () => {
                  if (
                    runCopy(drafts.currentPromptDraft) ||
                    runTeleport(drafts.currentPromptDraft)
                  ) {
                    return;
                  }
                  void handleHardQueue();
                },
                compactPromptPlaceholder: compactPlaceholder,
                promptPlaceholder,
                promptPlaceholderHint: placeholderHint,
                ghostText: promptSuggestion,
                onGhostText: onGhostEvent,
                canModifierSubmit:
                  (!isCloud || cloudSteerSupported) && canModifierSubmit,
                steerActiveThreadOnEnter: isCloud
                  ? cloudSteerSupported && steerActiveThreadOnEnter
                  : steerActiveThreadOnEnter,
                submitMode: moving ? { kind: "ready" } : submitMode,
                threadRuntimeDisplayStatus: runtimeStatus,
                voiceTarget: bottomVoiceTarget,
              }
        }
        executionReadOnly={moving}
        permissionReadOnly={moving}
        pluginComposerHost={normalPluginHost}
        pluginComposerScope={normalPluginHost.scope}
        textEffects={promptTextEffects}
        collapseResetKey={thread.id}
        focusEndKey={`${composerFocusRequestNonce}:${bottomFocusNonce}`}
        environmentSummary={environmentSummary}
        contextWindowUsage={contextWindowUsage ?? null}
        contextWindowNote={
          thread.providerId === "acp-cursor" && contextWindowUsage?.estimated
            ? "Cursor doesn't report token usage, so this is an estimate."
            : undefined
        }
        contextWindowActions={contextWindowActions}
        execution={exec.bottomExecutionConfig}
        permission={exec.bottomPermissionConfig}
        typeahead={typeaheadConfig}
        promptActions={promptActions}
        telemetryExecution={isCloud ? "cloud_sandbox" : "local"}
      />
      <UncensoredGateDialog
        gate={exec.uncensored.gate}
        onClose={() => exec.uncensored.setGate(null)}
        onGateChange={exec.uncensored.setGate}
        onConfirmed={() => exec.uncensored.setGate(null)}
      />
      {confirmPopup}
    </PromptDraftContextsContext.Provider>
  );
}
