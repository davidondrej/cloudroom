import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { defaultAppSettings, type PromptInput } from "@cloudroom/domain";
import type { ThreadTimelineResponse } from "@cloudroom/server-contract";
import {
  buildSideChatSubmitMode,
  canSubmitFollowUpShortcut,
  promptDraftToInput,
  shouldQueueFollowUpMessage,
} from "@cloudroom/client-core";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { UncensoredGateDialog } from "@/components/pickers/UncensoredGateDialog";
import { useComposerHostDraftNotifier, type PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import { FollowUpPromptBox, type FollowUpComposerProps } from "@/components/promptbox/FollowUpPromptBox";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { PromptDraftContextsContext } from "@/components/promptbox/editor/prompt-context-chip";
import { useTooBigFiles } from "@/components/promptbox/TooBigFiles";
import { FailedMessageNotice } from "@/components/promptbox/banner/FailedMessageNotice";
import { QueuedMessagesList, type QueuedMessageInlineEditor } from "@/components/promptbox/banner/QueuedMessagesList";
import { ThreadPendingInteractionBanner } from "@/components/thread/pending-interactions/ThreadPendingInteractionBanner";
import {
  ThreadTimelinePanelContent,
  ThreadTimelineSurface,
  type ThreadTimelineAddToChatHandler,
  type ThreadTimelineConsumerMessageAction,
  type ThreadTimelineLinkHandler,
  type ThreadTimelineLocalFileLinkHandler,
  type ThreadTimelineSurfaceProps,
} from "@/components/thread/timeline";
import { BottomAnchoredScrollBody } from "@/components/ui/bottom-anchored-scroll-body";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { PageShell } from "@/components/ui/page-shell.js";
import {
  useCreateThreadQueuedMessage,
  useSendThreadMessage,
  useStopThread,
} from "@/hooks/mutations/thread-runtime-mutations";
import { useMarkThreadRead } from "@/hooks/mutations/thread-state-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  getLatestPendingInteraction,
  isPendingInteractionStateUnknown,
  useThread,
  useThreadPendingInteractions,
  useThreadQueuedMessages,
  useThreadTimeline,
} from "@/hooks/queries/thread-queries";
import { useCopyCommand } from "@/hooks/useCopyCommand";
import { useLatestRef } from "@/hooks/useLatestRef";
import { holdPendingPromptMessage, type PromptDraftScope } from "@/hooks/usePromptDraftStorage";
import { useThreadReadTracking } from "@/hooks/useThreadReadTracking";
import { viewingOtherMac } from "@/cloud/mac-connection";
import { useComposerTextEffects } from "@/lib/composer/registry";
import { isDefiniteRejection, showMutationErrorToast } from "@/lib/display/errors";
import { plainError } from "@/lib/fix-prompts";
import { isChatCardPluginInteraction, isComputerUseRequest } from "@/lib/plugins/resolvers";
import {
  useActiveComposerDraft,
  useComposerAttachmentUploads,
  useInlineQueuedMessageEditing,
  useQueuedMessageActions,
} from "./composer-hooks";
import { useComposerTypeahead } from "./typeahead-hook";
import {
  InlineDraftComposer,
  PendingInteractionsQueryNotice,
  useQueuedInlineExecutionConfig,
} from "./composer-shared";
import {
  getThreadStopGen,
  isCloudFeatureSupported,
  notifyQueuedDelivery,
  submitCloudDraft,
  trackThreadQueueWrite,
  trackThreadSend,
  useFencedThreadStop,
} from "./thread-chat-session";
import { useThreadExecutionModel } from "./useThreadExecutionModel";

const selectUsage = (t: ThreadTimelineResponse) => t.contextWindowUsage ?? null;
let hostSeq = 0;
const nextHostKey = (prefix: string) => `${prefix}:host:${++hostSeq}`;

interface EmbeddedComposerProps {
  draftScope: PromptDraftScope;
  executionDefaultsThreadId: string;
  executionResetKey: string;
  executionEnvironmentId?: string;
  executionEnvironmentHostId?: string;
  permissionPolicy: "editable" | "snapshot";
  environmentSummary: ReactNode;
  pluginComposerBottomScope?: PluginComposerHost["scope"] | null;
  composerIdentity?: string;
  focusRequestKey?: number;
}

interface CompactModeProps {
  variant: "compact";
  threadId: string;
  projectId: string;
  providerId: string;
  promptContextEnvironmentId: string | null;
  resolveMentionLink: PromptMentionLinkResolver;
  leadingContent?: ReactNode;
  consumerMessageActions?: readonly ThreadTimelineConsumerMessageAction[];
  includePluginMessageActions?: boolean;
  onOpenLink?: ThreadTimelineLinkHandler;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  workspaceRootPath?: string;
  layout?: "contained" | "document";
  measure?: "panel" | "page";
  surfaceTone?: "background" | "sidebar";
  composer: EmbeddedComposerProps;
  footer?: never;
}

interface HostedFooterModeProps {
  variant: "hosted-footer";
  footer: ReactNode;
  scrollOverlay?: ReactNode;
  surface: ThreadTimelineSurfaceProps;
  composer?: never;
}

export type EmbeddedThreadChatProps = CompactModeProps | HostedFooterModeProps;

export function EmbeddedThreadChat(props: EmbeddedThreadChatProps) {
  if (props.variant === "hosted-footer") {
    return (
      <div data-thread-window="" data-wallpaper="thread" className="flex h-full min-h-0 min-w-0 flex-col overflow-clip">
        <PageShell
          key={props.surface.threadId}
          scrollBehavior="bottom-anchor"
          scrollAnchorThreadId={props.surface.threadId}
          shellClassName="!mx-0 !mt-0 md:!mx-0 md:!mt-0"
          contentClassName="gap-2 pt-4"
          footerClassName="chat-prompt-box"
          footer={props.footer}
          scrollOverlay={props.scrollOverlay}
        >
          <ThreadTimelineSurface {...props.surface} />
        </PageShell>
      </div>
    );
  }
  return <CompactThreadChat {...props} />;
}

function CompactThreadChat({
  threadId,
  projectId,
  providerId,
  promptContextEnvironmentId,
  resolveMentionLink,
  leadingContent,
  consumerMessageActions,
  includePluginMessageActions,
  onOpenLink,
  onOpenLocalFileLink,
  workspaceRootPath,
  layout = "contained",
  measure = "panel",
  surfaceTone = "background",
  composer,
}: CompactModeProps) {
  const steerOnEnter =
    useSystemConfig().data?.generalSettings.steerActiveThreadOnEnter ?? defaultAppSettings.steerActiveThreadOnEnter;
  const markThreadRead = useMarkThreadRead();
  const stopThread = useStopThread();
  const sendThreadMessage = useSendThreadMessage();
  const createQueuedMessage = useCreateThreadQueuedMessage();
  const threadQuery = useThread(threadId);
  const contextWindowUsage = useThreadTimeline(threadId, { select: selectUsage }).data ?? null;
  const interactionsQuery = useThreadPendingInteractions(threadId);
  const activeInteraction = getLatestPendingInteraction(interactionsQuery.data);
  const { data: listedQueue = [] } = useThreadQueuedMessages(threadId);

  useThreadReadTracking({ markThreadRead, thread: threadQuery.data });

  const thread = threadQuery.data;
  const threadProviderId = thread?.providerId ?? providerId;
  const displayStatus = thread?.runtime.displayStatus ?? "idle";
  const isCloud = thread?.executionTarget === "cloud";
  const isProvisioning = displayStatus === "provisioning" || displayStatus === "starting";

  // Chat-card plugin interactions (Secrets, GPU) sit in the timeline instead of replacing the composer.
  const isBlockingInteraction =
    activeInteraction !== null &&
    !(
      activeInteraction.origin?.kind === "plugin" &&
      isChatCardPluginInteraction(activeInteraction.origin.pluginId, activeInteraction.origin.rendererId)
    );
  const interactionsLoading = isPendingInteractionStateUnknown(interactionsQuery.data, interactionsQuery.isFetching);
  const interactionsUnavailable = activeInteraction === null && interactionsQuery.isError;
  const interactionHidesQueue = isBlockingInteraction || interactionsLoading || interactionsUnavailable;

  const exec = useThreadExecutionModel({
    threadId,
    threadProviderId,
    threadStatus: thread?.status,
    isCloud,
    isVisible: true,
    enabled: true,
    environmentId: composer.executionEnvironmentId ?? null,
    environmentHostId: composer.executionEnvironmentHostId,
    executionDefaultsThreadId: composer.executionDefaultsThreadId,
    resetKey: composer.executionResetKey,
    permissionPolicy: composer.permissionPolicy,
    localAuthActive: true,
    optimisticCloudCache: true,
  });

  const { isStopRequested, requestStop } = useFencedThreadStop(threadId, stopThread, thread?.status);

  const [focusNonce, setFocusNonce] = useState(0);
  const [inlineFocusNonce, setInlineFocusNonce] = useState(0);
  const [pendingSubmits, setPendingSubmits] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const bumpPending = useCallback((delta: 1 | -1) => {
    if (mountedRef.current) setPendingSubmits((n) => Math.max(0, n + delta));
  }, []);

  const clearInlineErrorRef = useRef<() => void>(() => {});
  const inlineEdit = useInlineQueuedMessageEditing({
    ownerThreadId: threadId,
    queuedMessages: listedQueue,
    onBeginEdit: () => {
      clearInlineErrorRef.current();
      setInlineFocusNonce((n) => n + 1);
    },
  });
  const queuedMessages = inlineEdit.shownQueuedMessages;
  const inlineSessionRef = useLatestRef(inlineEdit.queuedMessageDraftSession);
  const drafts = useActiveComposerDraft({
    draftScope: composer.draftScope,
    inlineDraft: inlineEdit.inlineEditingQueuedMessage?.draft ?? null,
    inlineSessionRef,
  });
  const tooBigFiles = useTooBigFiles({
    draft: drafts.promptDraft.storageKey,
    projectId,
    agent: exec.activeCloudProviderId,
    cloud: isCloud && !exec.cloudState.data?.vps,
    add: drafts.promptDraft.addAttachment,
  });
  const uploads = useComposerAttachmentUploads({
    projectId,
    addDraftAttachment: drafts.promptDraft.addAttachment,
    tooBigFiles,
    inlineEditSessionId: inlineEdit.queuedMessageDraftSession?.editSessionId ?? null,
    inlineSessionRef,
  });
  clearInlineErrorRef.current = () => uploads.dismissInlineAttachmentFailures();

  const { typeaheadConfig, promptActions } = useComposerTypeahead({
    projectId,
    providerId: exec.creation.selectedProviderId,
    environmentId: promptContextEnvironmentId,
    currentThreadId: threadId,
    selectedProviderComposerActions: exec.creation.selectedProviderComposerActions,
    resolveMentionLink,
  });

  const queueActions = useQueuedMessageActions({
    threadId,
    queuedMessages,
    sendProcessingPersistence: "clear-on-settle",
    onSaveSuccess: () => uploads.dismissInlineAttachmentFailures(),
    inlineEditingQueuedMessage: inlineEdit.inlineEditingQueuedMessage,
    dismissInlineQueuedMessageEditor: inlineEdit.dismissInlineQueuedMessageEditor,
    activeComposerDraftInput: drafts.activeComposerDraftInput,
    stopMutate: stopThread.mutate,
  });

  const submitMode = useMemo<FollowUpComposerProps["submitMode"]>(
    () =>
      buildSideChatSubmitMode({
        childThreadId: threadId,
        hasPendingInteraction: isBlockingInteraction,
        isDefaultExecutionOptionsLoading: exec.isDefaultExecutionOptionsLoading,
        isPendingInteractionsInitialLoading: interactionsLoading || interactionsUnavailable,
        isStopRequested,
        onStop: requestStop,
        runtimeDisplayStatus: displayStatus,
      }),
    [displayStatus, exec.isDefaultExecutionOptionsLoading, interactionsLoading, interactionsUnavailable, isBlockingInteraction, isStopRequested, requestStop, threadId],
  );

  const localRequestFields = useMemo(() => {
    const tier = !isCloud && exec.creation.supportsServiceTier ? exec.serviceTier : undefined;
    return {
      ...(exec.effectiveSelectedModel.length > 0
        ? {
            model: exec.effectiveSelectedModel,
            ...(exec.omitInheritedReasoningDuringLocalSwitch ? {} : { reasoningLevel: exec.followUpReasoningLevel }),
            ...(tier ? { serviceTier: tier } : {}),
          }
        : {}),
      // Send a mode only from the server's defaults, like the thread composer. Without them the picker is hidden, and a
      // saved mode the agent no longer offers (Manual on a Full-only agent) clamps to Full here. The server refuses it instead.
      ...(exec.effectivePermissionMode !== undefined && !isCloud && exec.hasConcreteDefaults
        ? { permissionMode: exec.effectivePermissionMode }
        : {}),
    };
  }, [
    exec.creation.supportsServiceTier,
    exec.effectivePermissionMode,
    exec.effectiveSelectedModel,
    exec.followUpReasoningLevel,
    exec.hasConcreteDefaults,
    exec.omitInheritedReasoningDuringLocalSwitch,
    exec.serviceTier,
    isCloud,
  ]);

  const runCopyCommand = useCopyCommand(threadId, drafts.promptDraft.clearIfCurrentMatches);

  const sendCloud = useCallback(
    (steer: boolean) =>
      submitCloudDraft({
        threadId,
        threadStatus: thread?.status,
        displayStatus,
        cloudModel: exec.cloudModel,
        cloudReasoning: exec.cloudReasoning,
        steer,
        remoteMac: viewingOtherMac(),
        promptDraft: drafts.promptDraft,
        checkUncensoredBeforeSubmit: exec.uncensored.checkBeforeSubmit,
        sendMessage: sendThreadMessage,
        stopMutate: stopThread.mutate,
        dismissFailures: uploads.dismissBottomAttachmentFailures,
        onPendingDelta: bumpPending,
        toastDelivery: true,
      }),
    [
      bumpPending,
      displayStatus,
      drafts.promptDraft,
      exec.cloudModel,
      exec.cloudReasoning,
      exec.uncensored.checkBeforeSubmit,
      sendThreadMessage,
      stopThread.mutate,
      thread?.status,
      threadId,
      uploads.dismissBottomAttachmentFailures,
    ],
  );

  const sendLocal = useCallback(
    async (steer: boolean): Promise<boolean> => {
      if (exec.localAuthBlockedReason !== null) return false;
      const draft = steer ? drafts.currentPromptDraft : drafts.promptDraft.getCurrent();
      const input: PromptInput[] = steer ? drafts.currentPromptDraftInput : promptDraftToInput(draft);
      if (!steer && runCopyCommand(draft)) return false;
      if (input.length === 0) return false;

      const preGateStopGen = getThreadStopGen(threadId);
      if (!steer && !(await exec.uncensored.checkBeforeSubmit())) return false;
      if (getThreadStopGen(threadId) > preGateStopGen) return false;

      const cleared = drafts.promptDraft.clearIfCurrentMatches(draft);
      uploads.dismissBottomAttachmentFailures();
      bumpPending(1);
      const releasePending = holdPendingPromptMessage(drafts.promptDraft.storageKey, draft);
      const queuing = !steer && shouldQueueFollowUpMessage(displayStatus);
      try {
        if (queuing) {
          await trackThreadQueueWrite(threadId, createQueuedMessage.mutateAsync({ id: threadId, input, ...localRequestFields }));
        } else {
          const result = await trackThreadSend(
            threadId,
            sendThreadMessage.mutateAsync({
              id: threadId,
              input,
              mode: steer ? "steer-if-active" : "queue-if-active",
              ...localRequestFields,
            }),
            stopThread.mutate,
          );
          notifyQueuedDelivery(result?.delivery);
        }
        releasePending();
        return true;
      } catch (error) {
        releasePending();
        drafts.promptDraft.restoreFailedSend(draft, { cleared, refused: isDefiniteRejection(error) });
        showMutationErrorToast({
          error,
          fallbackMessage: "Failed to send message",
          lifecycleOperation: queuing ? "queue_message" : "send_message",
        });
        return false;
      } finally {
        bumpPending(-1);
      }
    },
    [
      bumpPending,
      createQueuedMessage,
      displayStatus,
      drafts.currentPromptDraft,
      drafts.currentPromptDraftInput,
      drafts.promptDraft,
      exec.localAuthBlockedReason,
      exec.uncensored,
      localRequestFields,
      runCopyCommand,
      sendThreadMessage,
      stopThread.mutate,
      threadId,
      uploads,
    ],
  );

  // Reads stored draft so voice submissions still land if the drawer closes mid-send.
  const handleSubmit = useCallback(async (): Promise<boolean> => {
    if (!isCloud) return sendLocal(false);
    if (runCopyCommand(drafts.promptDraft.getCurrent())) return false;
    return sendCloud(false);
  }, [drafts.promptDraft, isCloud, runCopyCommand, sendCloud, sendLocal]);

  const cloudSteerSupported =
    isCloud && isCloudFeatureSupported(exec.cloudConnection.data, threadProviderId, "steer");
  const steerWhenReady = isProvisioning && (!isCloud || cloudSteerSupported);
  const isQueuePending = queueActions.queuedMessageActionPending || createQueuedMessage.isPending;
  const canModifierSubmit =
    (!isCloud || cloudSteerSupported) &&
    canSubmitFollowUpShortcut({
      hasPromptDraftInput: drafts.currentPromptDraftInput.length > 0,
      isFollowUpSubmitting: false,
      isQueueMutationPending: isQueuePending,
      queuedMessageCount: queuedMessages.length,
      runtimeDisplayStatus: displayStatus,
      submitModeKind: submitMode.kind,
    });

  const handleModifierSubmit = useCallback(() => {
    if (!canModifierSubmit || exec.localAuthBlockedReason !== null) return;
    if (drafts.currentPromptDraftInput.length === 0) {
      const head = queuedMessages[0];
      if (head) void queueActions.sendQueuedMessageById({ guard: "current-head", messageId: head.id, mode: "steer" });
      return;
    }
    void (isCloud ? sendCloud(true) : sendLocal(true));
  }, [canModifierSubmit, drafts.currentPromptDraftInput.length, exec.localAuthBlockedReason, isCloud, queueActions, queuedMessages, sendCloud, sendLocal]);

  const handleAddToChat = useCallback<ThreadTimelineAddToChatHandler>(
    (text, attachments, source) => {
      drafts.promptDraft.addQuote(text, attachments, source);
      setFocusNonce((n) => n + 1);
    },
    [drafts.promptDraft],
  );

  // Plugin composer host bridge for bottom and inline queued-message editors.
  const bottomHostKey = useMemo(() => nextHostKey(`${composer.composerIdentity ?? threadId}:bottom`), [composer.composerIdentity, threadId]);
  const activeInline = inlineEdit.inlineEditingQueuedMessage;
  const inlineOwnerId = activeInline?.ownerThreadId ?? null;
  const inlineMsgId = activeInline?.queuedMessageId ?? null;
  const inlineSessionId = activeInline?.editSessionId ?? null;
  const queuedHostKey = useMemo(
    () =>
      inlineOwnerId && inlineMsgId && inlineSessionId !== null
        ? nextHostKey(`queued:${inlineOwnerId}:${inlineMsgId}:${inlineSessionId}`)
        : null,
    [inlineMsgId, inlineOwnerId, inlineSessionId],
  );
  const activeBottomKeyRef = useRef<string | null>(null);
  const activeQueuedKeyRef = useRef<string | null>(null);
  const currentDraftRef = useRef(drafts.currentPromptDraft);
  const committedInlineRef = useRef(activeInline);
  useLayoutEffect(() => {
    currentDraftRef.current = drafts.currentPromptDraft;
    committedInlineRef.current = activeInline;
  }, [activeInline, drafts.currentPromptDraft]);
  useLayoutEffect(() => {
    activeBottomKeyRef.current = bottomHostKey;
    return () => {
      if (activeBottomKeyRef.current === bottomHostKey) activeBottomKeyRef.current = null;
    };
  }, [bottomHostKey]);
  useLayoutEffect(() => {
    activeQueuedKeyRef.current = queuedHostKey;
    return () => {
      if (activeQueuedKeyRef.current === queuedHostKey) activeQueuedKeyRef.current = null;
    };
  }, [queuedHostKey]);

  const subscribeBottomDraft = useComposerHostDraftNotifier(drafts.currentPromptDraft);
  const subscribeQueuedDraft = useComposerHostDraftNotifier(activeInline?.draft ?? null);
  const bottomScope = composer.pluginComposerBottomScope ?? null;
  const bottomPluginHost = useMemo<PluginComposerHost | null>(() => {
    if (!bottomScope) return null;
    const initial = currentDraftRef.current;
    return {
      scope: bottomScope,
      textEffectKey: bottomHostKey,
      getCurrent: () => (activeBottomKeyRef.current === bottomHostKey ? drafts.promptDraft.getCurrent() : initial),
      subscribeDraft: subscribeBottomDraft,
      setDraft: (draft) => {
        if (activeBottomKeyRef.current === bottomHostKey) drafts.promptDraft.setDraft(draft);
      },
      focus: () => {
        if (activeBottomKeyRef.current === bottomHostKey) setFocusNonce((n) => n + 1);
      },
    };
  }, [bottomHostKey, bottomScope, drafts.promptDraft, subscribeBottomDraft]);

  const { inlineEditingQueuedMessageRef, updateInlineQueuedMessage } = inlineEdit;
  const queuedPluginHost = useMemo<PluginComposerHost | null>(() => {
    if (!inlineOwnerId || !inlineMsgId || inlineSessionId === null || !queuedHostKey) return null;
    const initial = inlineEditingQueuedMessageRef.current?.draft ?? { attachments: [], mentions: [], text: "" };
    const matches = (cur: typeof committedInlineRef.current): cur is NonNullable<typeof cur> =>
      cur?.editSessionId === inlineSessionId && cur.ownerThreadId === inlineOwnerId && cur.queuedMessageId === inlineMsgId;
    return {
      scope: { kind: "queued-message", threadId: inlineOwnerId, queuedMessageId: inlineMsgId },
      textEffectKey: queuedHostKey,
      getCurrent: () => (activeQueuedKeyRef.current === queuedHostKey && matches(committedInlineRef.current) ? committedInlineRef.current.draft : initial),
      subscribeDraft: subscribeQueuedDraft,
      setDraft: (draft) => {
        if (activeQueuedKeyRef.current === queuedHostKey) updateInlineQueuedMessage((cur) => (matches(cur) ? { ...cur, draft } : cur));
      },
      isOpen: () => activeQueuedKeyRef.current === queuedHostKey,
      focus: () => {
        if (activeQueuedKeyRef.current === queuedHostKey) setInlineFocusNonce((n) => n + 1);
      },
    };
  }, [inlineEditingQueuedMessageRef, inlineMsgId, inlineOwnerId, inlineSessionId, queuedHostKey, subscribeQueuedDraft, updateInlineQueuedMessage]);

  const bottomTextEffects = useComposerTextEffects(bottomPluginHost?.textEffectKey ?? null);
  const queuedTextEffects = useComposerTextEffects(queuedPluginHost?.textEffectKey ?? null);
  const placeholder = isStopRequested ? "Stopping thread..." : isProvisioning ? "Provisioning thread..." : "Reply…";

  const inlineExecutionConfig = useQueuedInlineExecutionConfig(exec.compactExecutionConfig, activeInline);
  const inlineEditor = useMemo<QueuedMessageInlineEditor | undefined>(() => {
    if (!activeInline || !inlineExecutionConfig) return undefined;
    return {
      queuedMessageId: activeInline.queuedMessageId,
      queuedMessageIndex: activeInline.queuedMessageIndex,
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
          canModifierSubmit={drafts.activeComposerDraftInput.length > 0 && !queueActions.isUpdateQueuedMessagePending}
          collapseResetKey={`${threadId}:queued-message:${activeInline.queuedMessageId}`}
          compactPromptPlaceholder={placeholder}
          draft={drafts.activeComposerDraft}
          execution={inlineExecutionConfig}
          hideExecutionControls
          focusEndKey={`${activeInline.editSessionId}:${inlineFocusNonce}`}
          isSubmitting={queueActions.isUpdateQueuedMessagePending}
          onChangeMessage={drafts.handleChangeMessage}
          onSelectHistoryEntry={drafts.setActiveComposerDraft}
          permission={{ ...exec.bottomPermissionConfig, value: activeInline.permissionMode }}
          pluginComposerHost={queuedPluginHost}
          promptActions={promptActions}
          promptPlaceholder={placeholder}
          submit={() => void queueActions.handleSaveInlineQueuedMessage()}
          submitMode={{ kind: "ready" }}
          textEffects={queuedTextEffects}
          threadRuntimeDisplayStatus={displayStatus}
          typeahead={typeaheadConfig}
          voiceTarget={{ draftScope: composer.draftScope, inline: true }}
        />
      ),
    };
  }, [
    activeInline,
    composer.draftScope,
    displayStatus,
    drafts,
    exec.bottomPermissionConfig,
    inlineEdit.dismissInlineQueuedMessageEditor,
    inlineExecutionConfig,
    inlineFocusNonce,
    placeholder,
    projectId,
    promptActions,
    queueActions,
    queuedPluginHost,
    queuedTextEffects,
    threadId,
    typeaheadConfig,
    uploads,
  ]);

  const queuedStack =
    queuedMessages.length > 0 && !interactionHidesQueue ? (
      <QueuedMessagesList
        attachedToComposer
        queuedMessages={queuedMessages}
        resolveMentionLink={resolveMentionLink}
        attachmentProjectId={projectId}
        inlineEditor={inlineEditor}
        reorderable={!isCloud || exec.cloudConnection.data?.queue_reorder === true}
        sendAction={steerWhenReady ? "steer-when-ready" : "send-now"}
        sendFirstOnly={isCloud && thread?.status !== "active"}
        sendDisabled={queueActions.queuedMessageActionPending}
        actionDisabled={queueActions.queuedMessageActionPending}
        processingMessageId={queueActions.processingQueuedMessage?.id ?? null}
        processingAction={queueActions.processingQueuedMessage?.action ?? null}
        onSend={(id) => void queueActions.sendQueuedMessageById({ guard: "exists", messageId: id, mode: steerWhenReady ? "steer" : "auto" })}
        onReorder={queueActions.handleReorderQueuedMessage}
        onEdit={inlineEdit.beginEditQueuedMessage}
        onDelete={queueActions.handleDeleteQueuedMessage}
      />
    ) : null;

  const pendingBanner = interactionsUnavailable ? (
    <PendingInteractionsQueryNotice state="error" isRetrying={interactionsQuery.isFetching} onRetry={() => void interactionsQuery.refetch()} />
  ) : interactionsLoading ? (
    <PendingInteractionsQueryNotice state="loading" />
  ) : isBlockingInteraction ? (
    <ThreadPendingInteractionBanner interaction={activeInteraction} threadId={threadId} />
  ) : null;

  const startError = exec.retryCloudStart.error?.message ?? exec.cloudState.data?.error ?? null;
  const surfaceBg = surfaceTone === "sidebar" ? "bg-sidebar" : "bg-background";
  const canPickLocal = thread?.executionTarget === "local";

  const footer = (
    <div className={cn("relative", surfaceBg)}>
      <OverflowFade placement="above" tone={surfaceTone} />
      <div className="px-4 pb-4 pt-2">
        {isCloud && exec.cloudState.data?.failedStart && (
          <div
            role="alert"
            aria-label="Side chat status"
            className="mb-2 flex min-w-0 items-center gap-2 rounded-full border border-border bg-background py-1 pl-3 pr-2 text-xs text-muted-foreground"
          >
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
            <span className="min-w-0 flex-1 truncate text-foreground" title={startError ?? undefined}>
              {startError ? plainError(startError) : "Side chat didn't start"}
            </span>
            <button
              type="button"
              className="shrink-0 text-foreground underline underline-offset-2 disabled:opacity-50"
              disabled={exec.retryCloudStart.isPending}
              onClick={() => exec.retryCloudStart.mutate()}
            >
              Retry
            </button>
          </div>
        )}
        <PromptDraftContextsContext.Provider value={drafts.currentPromptDraft.contexts}>
          <FollowUpPromptBox
            header={exec.localAuthHeader}
            submitBlockedReason={exec.localAuthBlockedReason}
            threadProviderId={
              isCloud || (canPickLocal && exec.creation.modelCatalogIsVerified && exec.creation.selectedProviderId === threadProviderId)
                ? threadProviderId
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
                <FailedMessageNotice storageKey={drafts.promptDraft.storageKey} />
                {queuedStack}
              </>
            }
            pendingInteraction={pendingBanner}
            composer={{
              history: { currentDraft: drafts.currentPromptDraft, entries: [], onSelectEntry: drafts.promptDraft.setDraft },
              isFollowUpSubmitting: false,
              message: drafts.currentPromptDraft.text,
              mentionRanges: drafts.currentPromptDraft.mentions,
              onChangeMessage: drafts.promptDraft.setTextAndMentions,
              onModifierSubmit: handleModifierSubmit,
              onSubmit: handleSubmit,
              compactPromptPlaceholder: placeholder,
              promptPlaceholder: placeholder,
              canModifierSubmit,
              steerActiveThreadOnEnter: (!isCloud || cloudSteerSupported) && steerOnEnter,
              submitMode,
              threadRuntimeDisplayStatus: displayStatus,
              voiceTarget: { draftScope: composer.draftScope, send: handleSubmit },
            }}
            pluginComposerHost={bottomPluginHost}
            pluginComposerScope={bottomPluginHost?.scope ?? null}
            textEffects={bottomTextEffects}
            environmentSummary={composer.environmentSummary}
            contextWindowUsage={contextWindowUsage}
            execution={exec.bottomExecutionConfig}
            permission={exec.bottomPermissionConfig}
            permissionReadOnly={composer.permissionPolicy === "snapshot"}
            typeahead={typeaheadConfig}
            promptActions={promptActions}
            collapseResetKey={threadId}
            focusEndKey={`${focusNonce}:${composer.focusRequestKey ?? ""}:${interactionsLoading}`}
            isPrimaryComposer={false}
          />
        </PromptDraftContextsContext.Provider>
        <UncensoredGateDialog
          gate={exec.uncensored.gate}
          onClose={() => exec.uncensored.setGate(null)}
          onGateChange={exec.uncensored.setGate}
          onConfirmed={() => exec.uncensored.setGate(null)}
        />
      </div>
    </div>
  );

  const maxWidthClass = measure === "page" ? "max-w-[760px]" : "max-w-none";
  const timelineBody = (
    <ThreadTimelinePanelContent
      isTurnSubmitting={pendingSubmits > 0}
      leadingContent={leadingContent}
      consumerMessageActions={consumerMessageActions}
      includePluginMessageActions={includePluginMessageActions}
      onOpenLink={onOpenLink}
      onOpenLocalFileLink={onOpenLocalFileLink}
      onMessageAddToChat={handleAddToChat}
      onSelectionAddToChat={handleAddToChat}
      projectId={projectId}
      resolveMentionLink={resolveMentionLink}
      threadId={threadId}
      trailingContent={
        activeInteraction && !isBlockingInteraction ? (
          <div className="pt-2">
            <ThreadPendingInteractionBanner interaction={activeInteraction} threadId={threadId} />
          </div>
        ) : null
      }
      computerUseWaits={isComputerUseRequest(activeInteraction)}
      workspaceRootPath={workspaceRootPath}
    />
  );

  if (layout === "document") {
    return (
      <div key={threadId} data-thread-window="" data-surface-tone={surfaceTone} className={cn("flex min-w-0 flex-col overflow-x-clip", surfaceBg)}>
        <div className={cn("mx-auto flex w-full min-w-0 flex-col", measure === "page" ? "px-4 pb-3 pt-3" : "px-2 pb-3 pt-3", maxWidthClass)}>
          {timelineBody}
        </div>
        <div className="sticky bottom-0 z-20">{footer}</div>
      </div>
    );
  }

  return (
    <div data-thread-window="" data-surface-tone={surfaceTone} className="flex min-h-0 flex-1 flex-col">
      <BottomAnchoredScrollBody
        key={threadId}
        scrollAreaClassName={surfaceBg}
        contentClassName={measure === "page" ? "!pb-3 !pt-3" : "!px-2 !pb-3 !pt-3"}
        maxWidthClassName={maxWidthClass}
        footer={footer}
        scrollAnchorThreadId={threadId}
      >
        {timelineBody}
      </BottomAnchoredScrollBody>
    </div>
  );
}
