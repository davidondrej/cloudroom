import { MessageEditBlockedContext } from "./MessageActionBar.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type {
  ActiveThinking,
  ThreadOriginKind,
  ThreadRuntimeDisplayStatus,
} from "@cloudroom/domain";
import type { TimelineRow } from "@cloudroom/server-contract";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { Button } from "@cloudroom/shared-ui/button";
import { ConversationTimeline } from "@/components/ui/conversation.js";
import { HeightTransition } from "@/components/ui/height-transition.js";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useLiteMode } from "@/hooks/useLiteMode";
import { getLocalAttachmentPreviewSrc } from "@/lib/composer/image-previews";
import { toUserAttachmentImageSrc } from "@/lib/links/content-urls";
import { ThreadTimelineRows } from "./ThreadTimelineRows.js";
import { useAutoLoadOlderRows } from "./useAutoLoadOlderRows.js";
import { TimelineStatusIndicator } from "./TimelineStatusIndicator.js";
import type { TimelineTitleActionResolver } from "./TimelineTitleView.js";
import { TimelineReasoningExpansionProvider } from "./TimelineReasoningExpansion.js";
import { TimelineWorkingIndicator } from "./TimelineWorkingIndicator.js";
import { useNoInternet } from "./OfflineRow.js";
import { UnsentVoiceMessages } from "./UnsentVoiceMessages.js";
import { LoopOffer } from "./LoopOffer.js";
import { WaitingWakes } from "./WaitingWakes.js";
import type {
  ThreadTimelineForkMessageHandler,
  ThreadTimelineEditMessageHandler,
  ThreadTimelineInlineMessageEditor,
  ThreadTimelineAddToChatHandler,
  ThreadTimelineSendToMainMessageHandler,
  ThreadTimelineConsumerMessageAction,
  ThreadTimelineLinkHandler,
  ThreadTimelineLocalFileLinkHandler,
  ThreadTimelineOpenPluginPanelHandler,
  ThreadTimelineUnreadDividerPlacement,
} from "./types.js";

export interface HostConnectionNotice {
  label: string;
  tone: "pending" | "error";
}

export interface ThreadTimelineSurfaceProps {
  activeThinking: ActiveThinking | null;
  activeTurnStartedAt?: number;
  canSpawnChild?: boolean;
  contextBoundarySeq: number | null;
  threadOriginKind?: ThreadOriginKind | null;
  hasOlderTimelineRows?: boolean;
  hostConnectionNotice?: HostConnectionNotice | null;
  isLoadingOlderTimelineRows?: boolean;
  isThreadTimelinePending: boolean;
  timelineError: boolean;
  loadingContent?: ReactNode;
  leadingContent?: ReactNode;
  /** Shown right after the last message, like a card the agent posted. */
  trailingContent?: ReactNode;
  onForkMessage?: ThreadTimelineForkMessageHandler;
  onEditMessage?: ThreadTimelineEditMessageHandler;
  editMessageBlockedReason?: string;
  inlineMessageEditor?: ThreadTimelineInlineMessageEditor;
  onMessageAddToChat?: ThreadTimelineAddToChatHandler;
  onSendToMainMessage?: ThreadTimelineSendToMainMessageHandler;
  onSelectionAddToChat?: ThreadTimelineAddToChatHandler;
  consumerMessageActions?: readonly ThreadTimelineConsumerMessageAction[];
  includePluginMessageActions?: boolean;
  onLoadOlderRows?: () => Promise<void> | void;
  onOpenLink?: ThreadTimelineLinkHandler;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  onOpenPluginPanel?: ThreadTimelineOpenPluginPanelHandler;
  onTitleAction?: TimelineTitleActionResolver;
  projectId?: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  showOngoingIndicator: boolean;
  ongoingIndicatorLabel?: string;
  ongoingIndicatorShimmer?: boolean;
  isStopping?: boolean;
  stoppingAnchorAt?: number;
  timelineErrorClassName?: string;
  timelineRows: TimelineRow[];
  timelineNavigationTargetRowId?: string | null;
  threadId: string;
  threadRuntimeDisplayStatus: ThreadRuntimeDisplayStatus;
  unreadDividerAutoScroll?: boolean;
  unreadDividerPlacement?: ThreadTimelineUnreadDividerPlacement | null;
  workspaceRootPath: string | undefined;
}

interface BuildStopRequestedTimelineRowArgs {
  stoppingAnchorAt: number;
  threadId: string;
}

interface UseTimelineRowsWithPendingStopArgs {
  rows: TimelineRow[];
  isStopping: boolean;
  stoppingAnchorAt: number;
  threadId: string;
}

function buildStopRequestedTimelineRow({
  stoppingAnchorAt,
  threadId,
}: BuildStopRequestedTimelineRowArgs): TimelineRow {
  return {
    id: `${threadId}:pending-stop`,
    threadId,
    turnId: null,
    sourceSeqStart: 0,
    sourceSeqEnd: 0,
    startedAt: stoppingAnchorAt,
    createdAt: stoppingAnchorAt,
    kind: "system",
    systemKind: "operation",
    operationKind: "thread-interrupted",
    title: "Stop requested",
    detail: null,
    status: "pending",
    completedAt: null,
  };
}

function hasConfirmedStopRow(rows: readonly TimelineRow[]): boolean {
  return rows.some(
    (row) =>
      row.kind === "system" &&
      row.systemKind === "operation" &&
      row.operationKind === "thread-interrupted",
  );
}

function useTimelineRowsWithPendingStop({
  rows,
  isStopping,
  stoppingAnchorAt,
  threadId,
}: UseTimelineRowsWithPendingStopArgs): TimelineRow[] {
  return useMemo(() => {
    if (!isStopping || hasConfirmedStopRow(rows)) {
      return rows;
    }

    return [
      ...rows,
      buildStopRequestedTimelineRow({ stoppingAnchorAt, threadId }),
    ];
  }, [rows, isStopping, stoppingAnchorAt, threadId]);
}

export function ThreadTimelineSurface({
  activeThinking,
  activeTurnStartedAt,
  canSpawnChild,
  contextBoundarySeq,
  threadOriginKind = null,
  hasOlderTimelineRows = false,
  hostConnectionNotice,
  isLoadingOlderTimelineRows = false,
  isThreadTimelinePending,
  timelineError,
  loadingContent,
  leadingContent,
  trailingContent,
  onForkMessage,
  onEditMessage,
  editMessageBlockedReason,
  inlineMessageEditor,
  onMessageAddToChat,
  onSendToMainMessage,
  onSelectionAddToChat,
  consumerMessageActions,
  includePluginMessageActions,
  onLoadOlderRows,
  onOpenLink,
  onOpenLocalFileLink,
  onOpenPluginPanel,
  onTitleAction,
  projectId,
  resolveMentionLink,
  showOngoingIndicator,
  ongoingIndicatorLabel,
  ongoingIndicatorShimmer,
  isStopping = false,
  stoppingAnchorAt = 0,
  timelineErrorClassName = "mt-6 text-destructive",
  timelineRows,
  timelineNavigationTargetRowId,
  threadId,
  threadRuntimeDisplayStatus,
  unreadDividerAutoScroll,
  unreadDividerPlacement,
  workspaceRootPath,
}: ThreadTimelineSurfaceProps) {
  const systemConfigQuery = useSystemConfig();
  const resolveUserAttachmentImageSrc = useCallback(
    (path: string, attachmentProjectId?: string) =>
      getLocalAttachmentPreviewSrc(path) ??
      toUserAttachmentImageSrc(path, attachmentProjectId, threadId),
    [threadId],
  );
  const timelineWindowingEnabled =
    systemConfigQuery.data?.experiments.timelineWindowing ?? true;
  const showActiveThinking =
    activeThinking !== null && ongoingIndicatorLabel === undefined;
  const activeThinkingText = activeThinking?.text.trim() ?? "";
  const activeThinkingDetails =
    showActiveThinking && activeThinkingText.length > 0
      ? activeThinking?.text
      : undefined;
  const ongoingIndicatorKey =
    showActiveThinking && activeThinking
      ? activeThinking.id
      : (ongoingIndicatorLabel ?? "working");
  // Nothing spins in Lite mode, so a timer shows that the agent isn't stuck.
  const workingSince = useLiteMode() ? activeTurnStartedAt : undefined;
  const timelineRowsWithPendingStop = useTimelineRowsWithPendingStop({
    rows: timelineRows,
    isStopping,
    stoppingAnchorAt,
    threadId,
  });
  // "No internet" stands in for "Working..." until it's back.
  const noInternet = useNoInternet(timelineRows.at(-1), showOngoingIndicator);
  const showLoadOlderRows =
    hasOlderTimelineRows &&
    onLoadOlderRows !== undefined &&
    !isThreadTimelinePending &&
    !timelineError;

  return (
    <TimelineReasoningExpansionProvider key={threadId}>
      <ConversationTimeline className="flex-1">
        {leadingContent}
        {showLoadOlderRows ? (
          <LoadOlderMessages
            key={`context-boundary:${contextBoundarySeq}`}
            hasOlderTimelineRows={hasOlderTimelineRows}
            isLoadingOlderTimelineRows={isLoadingOlderTimelineRows}
            onLoadOlderRows={onLoadOlderRows}
          />
        ) : null}
        {isThreadTimelinePending ? (
          (loadingContent ?? <DelayedThreadLoadingIndicator />)
        ) : timelineError ? (
          <TimelineStatusIndicator
            label="Failed to load timeline"
            className={timelineErrorClassName}
          />
        ) : timelineRowsWithPendingStop.length > 0 ? (
          <MessageEditBlockedContext.Provider
            value={editMessageBlockedReason ?? null}
          >
            <ThreadTimelineRows
              canSpawnChild={canSpawnChild}
              threadOriginKind={threadOriginKind}
              onForkMessage={onForkMessage}
              onEditMessage={onEditMessage}
              inlineMessageEditor={inlineMessageEditor}
              onMessageAddToChat={onMessageAddToChat}
              onSendToMainMessage={onSendToMainMessage}
              onSelectionAddToChat={onSelectionAddToChat}
              consumerMessageActions={consumerMessageActions}
              includePluginMessageActions={includePluginMessageActions}
              onOpenLink={onOpenLink}
              onOpenLocalFileLink={onOpenLocalFileLink}
              onOpenPluginPanel={onOpenPluginPanel}
              onTitleAction={onTitleAction}
              projectId={projectId}
              resolveMentionLink={resolveMentionLink}
              resolveUserAttachmentImageSrc={resolveUserAttachmentImageSrc}
              hasOlderTimelineRows={hasOlderTimelineRows}
              isLoadingOlderTimelineRows={isLoadingOlderTimelineRows}
              onLoadOlderRows={onLoadOlderRows}
              timelineRows={timelineRowsWithPendingStop}
              timelineNavigationTargetRowId={timelineNavigationTargetRowId}
              timelineWindowingEnabled={timelineWindowingEnabled}
              threadId={threadId}
              threadRuntimeDisplayStatus={threadRuntimeDisplayStatus}
              unreadDividerAutoScroll={unreadDividerAutoScroll}
              unreadDividerPlacement={unreadDividerPlacement}
              workspaceRootPath={workspaceRootPath}
            />
          </MessageEditBlockedContext.Provider>
        ) : null}
        {isThreadTimelinePending || timelineError ? null : trailingContent}
        {isThreadTimelinePending ? null : (
          <UnsentVoiceMessages threadId={threadId} />
        )}
        {!isThreadTimelinePending && ["idle", "error"].includes(threadRuntimeDisplayStatus) ? (
          <WaitingWakes threadId={threadId} />
        ) : null}
        {/* Plugins draw one quiet line under the last message here (the Director's "can handle this"). */}
        <div className="contents" data-thread-timeline-end-slot={threadId} />
        {!isThreadTimelinePending && threadRuntimeDisplayStatus === "idle" ? (
          <LoopOffer key={threadId} threadId={threadId} />
        ) : null}
        {hostConnectionNotice ? (
          <TimelineStatusIndicator
            label={hostConnectionNotice.label}
            className={
              hostConnectionNotice.tone === "error"
                ? "mt-4 text-destructive"
                : "mt-4"
            }
          />
        ) : null}
        <HeightTransition visible={showOngoingIndicator && noInternet !== true}>
          <TimelineWorkingIndicator
            key={ongoingIndicatorKey}
            details={activeThinkingDetails}
            reasoningId={activeThinking?.id}
            isThinking={showActiveThinking}
            label={ongoingIndicatorLabel}
            shimmer={ongoingIndicatorShimmer}
            startedAt={workingSince}
          />
        </HeightTransition>
      </ConversationTimeline>
    </TimelineReasoningExpansionProvider>
  );
}

function LoadOlderMessages({
  hasOlderTimelineRows,
  isLoadingOlderTimelineRows,
  onLoadOlderRows,
}: {
  hasOlderTimelineRows: boolean;
  isLoadingOlderTimelineRows: boolean;
  onLoadOlderRows: () => Promise<void> | void;
}) {
  const { sentinelRef, isAutoLoadEnabled, loadOlderRows } =
    useAutoLoadOlderRows({
      hasOlderTimelineRows,
      isLoadingOlderTimelineRows,
      onLoadOlderRows,
    });

  return (
    <div ref={sentinelRef} className="flex justify-center pt-2 mb-3">
      {isAutoLoadEnabled ? (
        <span
          className="text-muted-foreground text-xs"
          aria-live="polite"
          role="status"
        >
          {isLoadingOlderTimelineRows ? "Loading older messages…" : " "}
        </span>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={loadOlderRows}
          disabled={isLoadingOlderTimelineRows}
        >
          <Icon name="ChevronUp" aria-hidden="true" />
          {isLoadingOlderTimelineRows
            ? "Loading older messages..."
            : "Load older messages"}
        </Button>
      )}
    </div>
  );
}

const LOADING_INDICATOR_REVEAL_DELAY_MS = 200;

function DelayedThreadLoadingIndicator() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(
      () => setVisible(true),
      LOADING_INDICATOR_REVEAL_DELAY_MS,
    );
    return () => window.clearTimeout(id);
  }, []);

  if (!visible) {
    return null;
  }

  return <ThreadTimelineLoadingSkeleton />;
}

function ThreadTimelineLoadingSkeleton() {
  return (
    <div className="mt-6 space-y-5" role="status" aria-label="Loading thread">
      <div className="flex justify-end px-2">
        <Skeleton className="h-12 w-3/5" />
      </div>
      <div className="space-y-2 px-2">
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
      <div className="space-y-2.5 px-2">
        <div className="flex items-center gap-2">
          <Skeleton className="size-3.5 shrink-0 rounded" />
          <Skeleton className="h-3 w-2/5" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton className="size-3.5 shrink-0 rounded" />
          <Skeleton className="h-3 w-1/2" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton className="size-3.5 shrink-0 rounded" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
      <div className="space-y-2 px-2">
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-2/3" />
      </div>
    </div>
  );
}
