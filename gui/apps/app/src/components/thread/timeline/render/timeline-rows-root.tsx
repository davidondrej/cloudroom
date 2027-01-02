import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { collectTimelineAutoExpansionRowIds, getThreadRoutePath, isRunningThreadRuntimeDisplayStatus } from "@cloudroom/client-core";
import type { ThreadOriginKind, ThreadRuntimeDisplayStatus } from "@cloudroom/domain";
import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import type { TimelineRow } from "@cloudroom/server-contract";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { useMessageHostReader } from "@/components/plugin/plugin-composer-host";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { AutoHeightContainer } from "@/components/ui/height-transition.js";
import { buildMessageDirectiveRegistry, MessageDirectiveRegistryProvider } from "@/components/ui/markdown-message-directives.js";
import { useCommandWaiting } from "@/hooks/queries/cloudroom-queries";
import { fetchThreadConversationOutline, useIsCloudThread } from "@/hooks/queries/thread-queries";
import { useSlowRenderSpan } from "@/lib/perf";
import { EMPTY_PLUGIN_SLOT_SNAPSHOT, getPluginSlotSnapshot, subscribePluginSlots } from "@/lib/plugins/slots";
import { findWaitingAgentSwitchRowId, WaitingAgentSwitchRowIdContext } from "../AgentSwitchRow.js";
import { findLatestAuthFailureRowId, LatestAuthFailureRowIdContext } from "../AuthFailureRow.js";
import { findLatestCloudLoginRowId, hasNewerStart, LatestCloudLoginRowIdContext, NewerStartContext, ThreadRunningContext } from "../CloudLoginRow.js";
import { findLatestErrorRecoveryRowId, LatestErrorRecoveryRowIdContext } from "../ErrorRecoveryRow.js";
import { findLatestLocalModelErrorRowId, LatestLocalModelErrorRowIdContext } from "../LocalModelErrorRow.js";
import { MemoryOfferProvider } from "../MemoryOffer.js";
import { findLatestPlanLimitRowId, LatestPlanLimitRowIdContext } from "../plan-limit-agents.js";
import type {
  ThreadTimelineAddToChatHandler, ThreadTimelineAddToChatSource, ThreadTimelineConsumerMessageAction,
  ThreadTimelineEditMessageHandler, ThreadTimelineForkMessageHandler, ThreadTimelineImageViewSrcResolver,
  ThreadTimelineInlineMessageEditor, ThreadTimelineLinkHandler, ThreadTimelineLocalFileLinkHandler,
  ThreadTimelineOpenPluginPanelHandler, ThreadTimelineSendToMainMessageHandler,
  ThreadTimelineUnreadDividerPlacement, UserAttachmentImageSrcResolver,
} from "../model/timeline-contracts.js";
import type { MessageProseSelection } from "../prose/selection-geometry.js";
import { TimelineSelectionMenu } from "../prose/selection-menu.js";
import { TimelineWindowingMeasurementsContext } from "../scroll/windowing-context.js";
import type { TimelineTitleActionResolver, TimelineTitleLinkResolver } from "../work/row-chrome.js";
import {
  addMessageToChatHandler, CommandWaitingContext, EMPTY_CONSUMER_MESSAGE_ACTIONS, EMPTY_ROW_ID_SET,
  LatestActionableAssistantMessageIdContext, LatestActionableUserMessageIdContext, LatestConversationRowIdContext,
  PagesContext, StreamingAssistantMessageIdContext, TimelineRendererStaticContext, TimelineTurnStateContext,
  TimelineWindowingEnabledContext, useMessageNumberResolver, useStableReadonlySet, useTimelineViewRowsCache,
  type TimelineRendererStaticContextValue, type TimelineTurnStateContextValue,
} from "./contexts.js";
import {
  buildRowPluginMessageActions, findLastActionableAssistantMessageId, findLastActionableUserMessageId,
  findLastConversationRowId, findPages, findStreamingAssistantMessageId, getThreadWindowingMeasurements,
  mergeTerminalExpansionIds, timelineHeightSnapRevision, TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT,
} from "./projection.js";
import { TimelineRowsList } from "./row-views.js";

export interface ThreadTimelineRowsProps {
  timelineWindowingEnabled?: boolean;
  initialExpanded?: ReadonlySet<string>;
  canSpawnChild?: boolean;
  threadOriginKind?: ThreadOriginKind | null;
  onForkMessage?: ThreadTimelineForkMessageHandler;
  onEditMessage?: ThreadTimelineEditMessageHandler;
  inlineMessageEditor?: ThreadTimelineInlineMessageEditor;
  onMessageAddToChat?: ThreadTimelineAddToChatHandler;
  onSendToMainMessage?: ThreadTimelineSendToMainMessageHandler;
  onSelectionAddToChat?: ThreadTimelineAddToChatHandler;
  consumerMessageActions?: readonly ThreadTimelineConsumerMessageAction[];
  includePluginMessageActions?: boolean;
  onOpenLink?: ThreadTimelineLinkHandler;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  onOpenPluginPanel?: ThreadTimelineOpenPluginPanelHandler;
  onTitleAction?: TimelineTitleActionResolver;
  projectId?: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveImageViewSrc?: ThreadTimelineImageViewSrcResolver;
  resolveUserAttachmentImageSrc?: UserAttachmentImageSrcResolver;
  hasOlderTimelineRows?: boolean;
  isLoadingOlderTimelineRows?: boolean;
  onLoadOlderRows?: () => Promise<void> | void;
  timelineRows: TimelineRow[];
  timelineNavigationTargetRowId?: string | null;
  threadId?: string;
  threadRuntimeDisplayStatus: ThreadRuntimeDisplayStatus;
  unreadDividerAutoScroll?: boolean;
  unreadDividerPlacement?: ThreadTimelineUnreadDividerPlacement | null;
  workspaceRootPath: string | undefined;
}

function CloudroomCardProviders({
  rows,
  scopeActive,
  threadId,
  waitingSwitchId,
  children,
}: {
  rows: readonly ThreadTimelineViewRow[];
  scopeActive: boolean;
  threadId: string | undefined;
  waitingSwitchId: string | null;
  children: ReactNode;
}) {
  const latestPlanLimit = useMemo(() => findLatestPlanLimitRowId(rows, scopeActive), [rows, scopeActive]);
  const latestLocalModel = useMemo(() => findLatestLocalModelErrorRowId(rows, scopeActive), [rows, scopeActive]);
  const latestCloudLogin = useMemo(() => findLatestCloudLoginRowId(rows) ?? null, [rows]);
  const newerStart = useMemo(() => hasNewerStart(rows) === true, [rows]);
  const latestAuthFailure = useMemo(() => findLatestAuthFailureRowId(rows, scopeActive), [rows, scopeActive]);
  const latestErrorRecovery = useMemo(() => findLatestErrorRecoveryRowId(rows, scopeActive), [rows, scopeActive]);

  return (
    <ThreadRunningContext.Provider value={scopeActive}>
      <NewerStartContext.Provider value={newerStart}>
        <LatestCloudLoginRowIdContext.Provider value={latestCloudLogin}>
          <LatestAuthFailureRowIdContext.Provider value={latestAuthFailure}>
            <LatestErrorRecoveryRowIdContext.Provider value={latestErrorRecovery}>
              <LatestPlanLimitRowIdContext.Provider value={latestPlanLimit}>
                <LatestLocalModelErrorRowIdContext.Provider value={latestLocalModel}>
                  <WaitingAgentSwitchRowIdContext.Provider value={waitingSwitchId}>
                    <MemoryOfferProvider threadId={threadId} rows={rows}>
                      {children}
                    </MemoryOfferProvider>
                  </WaitingAgentSwitchRowIdContext.Provider>
                </LatestLocalModelErrorRowIdContext.Provider>
              </LatestPlanLimitRowIdContext.Provider>
            </LatestErrorRecoveryRowIdContext.Provider>
          </LatestAuthFailureRowIdContext.Provider>
        </LatestCloudLoginRowIdContext.Provider>
      </NewerStartContext.Provider>
    </ThreadRunningContext.Provider>
  );
}

export function TimelineRowsOrchestrator(props: ThreadTimelineRowsProps) {
  useSlowRenderSpan("timeline_rows");
  const {
    canSpawnChild = false,
    hasOlderTimelineRows = false,
    threadId,
    threadOriginKind = null,
    timelineRows,
    timelineWindowingEnabled = false,
    projectId,
    onEditMessage,
    onForkMessage,
    onSelectionAddToChat,
    onOpenPluginPanel,
  } = props;

  const queryClient = useQueryClient();
  const getViewRows = useTimelineViewRowsCache(threadId);
  const [measurements] = useState(() => getThreadWindowingMeasurements(threadId));
  const rows = useMemo(() => getViewRows(timelineRows), [getViewRows, timelineRows]);
  const resolveMessageNumber = useMessageNumberResolver({ hasOlderTimelineRows, threadId, timelineRows });

  const scopeActive = isRunningThreadRuntimeDisplayStatus(props.threadRuntimeDisplayStatus);
  const isCloud = useIsCloudThread(threadId);
  const commandWaiting = useCommandWaiting(threadId);
  const pages = useMemo(() => findPages(rows, isCloud), [isCloud, rows]);

  const latestAssistantId = useMemo(() => findLastActionableAssistantMessageId(rows), [rows]);
  const latestConversationId = useMemo(() => findLastConversationRowId(rows), [rows]);
  const latestUserId = useMemo(
    () => findLastActionableUserMessageId(rows, onSelectionAddToChat !== undefined || onEditMessage !== undefined),
    [onEditMessage, onSelectionAddToChat, rows],
  );
  const waitingSwitchId = useMemo(() => findWaitingAgentSwitchRowId(rows), [rows]);
  // A model picked mid-turn waits below the turn that still runs.
  const activeWorkRows = useMemo(
    () => (waitingSwitchId ? rows.filter((r) => r.id !== waitingSwitchId) : rows),
    [rows, waitingSwitchId],
  );
  const streamingAssistantId = useMemo(
    () => (scopeActive ? findStreamingAssistantMessageId(activeWorkRows) : null),
    [activeWorkRows, scopeActive],
  );

  const autoExpansion = useMemo(
    () => collectTimelineAutoExpansionRowIds({ rows: activeWorkRows, scopeActive }),
    [activeWorkRows, scopeActive],
  );
  const liveExpanded = useStableReadonlySet(autoExpansion.liveExpandedRowIds);
  const [terminalLatch, setTerminalLatch] = useState(() => ({
    frontier: autoExpansion.terminalFrontierRowIds,
    accumulated: mergeTerminalExpansionIds(EMPTY_ROW_ID_SET, autoExpansion.terminalFrontierRowIds),
  }));
  let accumulatedTerminal = terminalLatch.accumulated;
  if (autoExpansion.terminalFrontierRowIds.size > 0 && terminalLatch.frontier !== autoExpansion.terminalFrontierRowIds) {
    accumulatedTerminal = mergeTerminalExpansionIds(terminalLatch.accumulated, autoExpansion.terminalFrontierRowIds);
    setTerminalLatch({ frontier: autoExpansion.terminalFrontierRowIds, accumulated: accumulatedTerminal });
  }
  const terminalExpanded = useStableReadonlySet(accumulatedTerminal);
  const initialExpanded = useStableReadonlySet(props.initialExpanded ?? EMPTY_ROW_ID_SET);

  const directiveSlots = useSyncExternalStore(
    subscribePluginSlots,
    () => getPluginSlotSnapshot().messageDirectives,
    () => EMPTY_PLUGIN_SLOT_SNAPSHOT.messageDirectives,
  );
  const rawActionSlots = useSyncExternalStore(
    subscribePluginSlots,
    () => getPluginSlotSnapshot().messageActions,
    () => EMPTY_PLUGIN_SLOT_SNAPSHOT.messageActions,
  );
  // Fork-only actions (side chat) show exactly where the Fork button does.
  const canFork = onForkMessage !== undefined;
  const actionSlots = useMemo(
    () => (canFork ? rawActionSlots : rawActionSlots.filter((s) => !s.experimental_requiresFork)),
    [canFork, rawActionSlots],
  );
  const directiveRegistry = useMemo(() => buildMessageDirectiveRegistry(directiveSlots), [directiveSlots]);
  const resolveSegmentLinkHref = useMemo<TimelineTitleLinkResolver>(
    () => (link) => (projectId !== undefined ? getThreadRoutePath({ projectId, threadId: link.threadId }) : null),
    [projectId],
  );

  const selectionForkHandler = canSpawnChild ? onForkMessage : undefined;
  const hasSelectionActions =
    onSelectionAddToChat !== undefined ||
    (threadId !== undefined && actionSlots.length > 0) ||
    selectionForkHandler !== undefined;

  const [selectionState, setSelectionState] = useState<{
    rowId: string;
    selection: MessageProseSelection;
    message: ThreadChatMessageReference;
  } | null>(null);

  const reportProseSelection = useMemo(
    () =>
      hasSelectionActions
        ? (rowId: string, selection: MessageProseSelection | null, message: ThreadChatMessageReference) => {
            setSelectionState((cur) => (selection ? { rowId, selection, message } : cur?.rowId === rowId ? null : cur));
          }
        : undefined,
    [hasSelectionActions],
  );
  const dismissSelection = useCallback(() => setSelectionState(null), []);

  const prefetchThreadId = selectionState && hasOlderTimelineRows ? threadId : undefined;
  useEffect(() => {
    if (!prefetchThreadId) return;
    void fetchThreadConversationOutline(queryClient, prefetchThreadId).catch(() => {});
  }, [prefetchThreadId, queryClient]);

  const handleSelectionReply = useCallback(
    (text: string, attachments?: Parameters<ThreadTimelineAddToChatHandler>[1], source?: ThreadTimelineAddToChatSource) => {
      onSelectionAddToChat?.(text, attachments, source);
      setSelectionState(null);
    },
    [onSelectionAddToChat],
  );
  const selectionReplyHandler = onSelectionAddToChat ? handleSelectionReply : undefined;
  const selectionSeqEnd = selectionState?.selection.sourceSeqEnd;
  const onSelectionFork =
    selectionForkHandler && selectionState && selectionSeqEnd !== undefined
      ? () => {
          const dispatch = (messageNumber: number | null) =>
            selectionForkHandler({ sourceSeqEnd: selectionSeqEnd, context: { text: selectionState.selection.text, messageNumber } });
          const num = resolveMessageNumber(selectionState.rowId);
          if (num instanceof Promise) void num.then(dispatch);
          else dispatch(num);
        }
      : undefined;

  const getMessageHost = useMessageHostReader();
  const selectionPluginActions = useMemo(
    () =>
      selectionState
        ? (buildRowPluginMessageActions({
            getMessageHost: props.includePluginMessageActions === false ? undefined : getMessageHost,
            slots: actionSlots,
            timelineThreadId: threadId,
            message: selectionState.message,
            selectedText: selectionState.selection.text,
            openThreadPanel: onOpenPluginPanel,
          }) ?? [])
        : [],
    [actionSlots, getMessageHost, onOpenPluginPanel, props.includePluginMessageActions, selectionState, threadId],
  );

  const staticCtx = useMemo<TimelineRendererStaticContextValue>(
    () => ({
      canSpawnChild,
      getViewRows,
      resolveMessageNumber,
      onForkMessage,
      onEditMessage,
      inlineMessageEditor: props.inlineMessageEditor,
      onMessageAddToChat: props.onMessageAddToChat,
      onSendToMainMessage: props.onSendToMainMessage,
      onSelectionAddToChat: selectionReplyHandler,
      pluginMessageActions:
        threadId === undefined || props.includePluginMessageActions === false
          ? EMPTY_PLUGIN_SLOT_SNAPSHOT.messageActions
          : actionSlots,
      consumerMessageActions: props.consumerMessageActions ?? EMPTY_CONSUMER_MESSAGE_ACTIONS,
      reportProseSelection,
      threadOriginKind,
      onOpenLink: props.onOpenLink,
      onOpenLocalFileLink: props.onOpenLocalFileLink,
      onOpenPluginPanel,
      onTitleAction: props.onTitleAction,
      projectId,
      resolveImageViewSrc: props.resolveImageViewSrc,
      resolveMentionLink: props.resolveMentionLink,
      resolveSegmentLinkHref,
      resolveUserAttachmentImageSrc: props.resolveUserAttachmentImageSrc,
      threadId,
      workspaceRootPath: props.workspaceRootPath,
    }),
    [
      actionSlots, canSpawnChild, getViewRows, onEditMessage, onForkMessage, onOpenPluginPanel, projectId,
      props.consumerMessageActions, props.includePluginMessageActions, props.inlineMessageEditor,
      props.onMessageAddToChat, props.onOpenLink, props.onOpenLocalFileLink, props.onSendToMainMessage,
      props.onTitleAction, props.resolveImageViewSrc, props.resolveMentionLink,
      props.resolveUserAttachmentImageSrc, props.workspaceRootPath, reportProseSelection,
      resolveMessageNumber, resolveSegmentLinkHref, selectionReplyHandler, threadId, threadOriginKind,
    ],
  );
  const turnCtx = useMemo<TimelineTurnStateContextValue>(
    () => ({ initialAutoExpandedRowIds: initialExpanded, liveAutoExpandedRowIds: liveExpanded, terminalAutoExpandedRowIds: terminalExpanded }),
    [initialExpanded, liveExpanded, terminalExpanded],
  );

  return (
    <MessageDirectiveRegistryProvider registry={directiveRegistry}>
      <TimelineRendererStaticContext.Provider value={staticCtx}>
        <LatestActionableAssistantMessageIdContext.Provider value={latestAssistantId}>
          <LatestActionableUserMessageIdContext.Provider value={latestUserId}>
            <LatestConversationRowIdContext.Provider value={latestConversationId}>
              <CommandWaitingContext.Provider value={commandWaiting}>
                <PagesContext.Provider value={pages}>
                  <StreamingAssistantMessageIdContext.Provider value={streamingAssistantId}>
                    <TimelineTurnStateContext.Provider value={turnCtx}>
                      <TimelineWindowingMeasurementsContext.Provider value={measurements}>
                        <TimelineWindowingEnabledContext.Provider value={timelineWindowingEnabled}>
                          <AutoHeightContainer
                            disabled={timelineWindowingEnabled && rows.length >= TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT}
                            snapRevision={timelineHeightSnapRevision(timelineRows)}
                          >
                            <CloudroomCardProviders rows={rows} scopeActive={scopeActive} threadId={threadId} waitingSwitchId={waitingSwitchId}>
                              <TimelineRowsList
                                hasOlderTimelineRows={hasOlderTimelineRows}
                                isLoadingOlderTimelineRows={props.isLoadingOlderTimelineRows}
                                navigationTargetRowId={props.timelineNavigationTargetRowId}
                                onLoadOlderRows={props.onLoadOlderRows}
                                rows={rows}
                                scopeActive={scopeActive}
                                showAssistantMessageActions
                                compactActivityIntents={false}
                                spacing="top-level"
                                unreadDividerAutoScroll={props.unreadDividerAutoScroll ?? true}
                                unreadDividerPlacement={props.unreadDividerPlacement ?? null}
                              />
                            </CloudroomCardProviders>
                          </AutoHeightContainer>
                        </TimelineWindowingEnabledContext.Provider>
                      </TimelineWindowingMeasurementsContext.Provider>
                      {hasSelectionActions ? (
                        <TimelineSelectionMenu
                          selection={selectionState?.selection ?? null}
                          onAddToChat={
                            selectionState
                              ? addMessageToChatHandler(selectionReplyHandler, selectionState.rowId, resolveMessageNumber)
                              : undefined
                          }
                          onFork={onSelectionFork}
                          pluginActions={selectionPluginActions}
                          onDismiss={dismissSelection}
                        />
                      ) : null}
                    </TimelineTurnStateContext.Provider>
                  </StreamingAssistantMessageIdContext.Provider>
                </PagesContext.Provider>
              </CommandWaitingContext.Provider>
            </LatestConversationRowIdContext.Provider>
          </LatestActionableUserMessageIdContext.Provider>
        </LatestActionableAssistantMessageIdContext.Provider>
      </TimelineRendererStaticContext.Provider>
    </MessageDirectiveRegistryProvider>
  );
}
