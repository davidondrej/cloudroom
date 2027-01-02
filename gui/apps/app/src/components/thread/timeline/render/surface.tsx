import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ActiveThinking, ThreadOriginKind, ThreadRuntimeDisplayStatus } from "@cloudroom/domain";
import type { TimelineRow } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { isComputerUseRow, showsLiveThinking } from "@cloudroom/thread-view";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { ConversationTimeline } from "@/components/ui/conversation.js";
import { HeightTransition } from "@/components/ui/height-transition.js";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useLiteMode } from "@/hooks/useLiteMode";
import { getLocalAttachmentPreviewSrc } from "@/lib/composer/image-previews";
import { toUserAttachmentImageSrc } from "@/lib/links/content-urls";
import { useThreadProvider } from "../../thread-provider-context.js";
import { ComputerUseWaitsContext } from "../ComputerUseChapterRow.js";
import { LoopOffer } from "../LoopOffer.js";
import { MessageEditBlockedContext } from "../message/action-bar.js";
import type {
  ThreadTimelineAddToChatHandler, ThreadTimelineConsumerMessageAction, ThreadTimelineEditMessageHandler,
  ThreadTimelineForkMessageHandler, ThreadTimelineInlineMessageEditor, ThreadTimelineLinkHandler,
  ThreadTimelineLocalFileLinkHandler, ThreadTimelineOpenPluginPanelHandler, ThreadTimelineSendToMainMessageHandler,
  ThreadTimelineUnreadDividerPlacement,
} from "../model/timeline-contracts.js";
import { useNoInternet } from "../OfflineRow.js";
import { TimelineReasoningExpansionProvider, TimelineStatusIndicator } from "../primitives/status-widgets.js";
import { SlowAgentOffer } from "../SlowAgentOffer.js";
import { TimelineWorkingIndicator } from "../primitives/working-indicator.js";
import { useAutoLoadOlderRows } from "../scroll/auto-load-older.js";
import { ThreadTimelineRows } from "../ThreadTimelineRows.js";
import { UnsentVoiceMessages } from "../UnsentVoiceMessages.js";
import { WaitingReport } from "../WaitingReport.js";
import { WaitingWakes } from "../WaitingWakes.js";
import type { TimelineTitleActionResolver } from "../work/row-chrome.js";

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
  /** Always the last line of the chat, also below "Working...". */
  lastLine?: ReactNode;
  /** `trailingContent` asks to allow computer use, so the step that waits for the answer stays hidden. */
  computerUseWaits?: boolean;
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

function PendingSkeleton() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setShown(true), 200);
    return () => window.clearTimeout(id);
  }, []);
  if (!shown) return null;
  return (
    <div className="mt-6 space-y-5" role="status" aria-label="Loading thread">
      <div className="flex justify-end px-2"><Skeleton className="h-12 w-3/5" /></div>
      <div className="space-y-2 px-2">
        <Skeleton className="h-3.5 w-11/12" /><Skeleton className="h-3.5 w-full" /><Skeleton className="h-3.5 w-3/4" />
      </div>
      <div className="space-y-2.5 px-2">
        {["w-2/5", "w-1/2", "w-1/3"].map((w) => (
          <div key={w} className="flex items-center gap-2"><Skeleton className="size-3.5 shrink-0 rounded" /><Skeleton className={`h-3 ${w}`} /></div>
        ))}
      </div>
      <div className="space-y-2 px-2"><Skeleton className="h-3.5 w-5/6" /><Skeleton className="h-3.5 w-2/3" /></div>
    </div>
  );
}

function OlderMessagesSentinel(props: {
  hasOlderTimelineRows: boolean;
  isLoadingOlderTimelineRows: boolean;
  onLoadOlderRows: () => Promise<void> | void;
}) {
  const { sentinelRef, isAutoLoadEnabled, loadOlderRows } = useAutoLoadOlderRows(props);
  return (
    <div ref={sentinelRef} className="mb-3 flex justify-center pt-2">
      {isAutoLoadEnabled ? (
        <span className="text-xs text-muted-foreground" aria-live="polite" role="status">
          {props.isLoadingOlderTimelineRows ? "Loading older messages…" : "\u00A0"}
        </span>
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={loadOlderRows} disabled={props.isLoadingOlderTimelineRows}>
          <Icon name="ChevronUp" aria-hidden="true" />
          {props.isLoadingOlderTimelineRows ? "Loading older messages..." : "Load older messages"}
        </Button>
      )}
    </div>
  );
}

/** The running turn's newest finished thought. It stays up while tools run, until the next thought or the reply. */
function latestThought(rows: readonly TimelineRow[]): string | undefined {
  let replying = true;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    if (row.kind === "turn") return undefined;
    if (row.kind === "conversation") {
      // A steer lands inside the running turn. Any other message starts a new one.
      if (row.role === "user" && row.turnRequest.kind === "message") return undefined;
      if (row.role === "assistant" && replying) return undefined;
      continue;
    }
    if (row.kind === "system" && row.systemKind === "operation" && row.operationKind === "reasoning") {
      return row.detail ?? undefined;
    }
    replying = false;
  }
  return undefined;
}

export function ThreadTimelineSurface(props: ThreadTimelineSurfaceProps) {
  const {
    activeThinking, activeTurnStartedAt, contextBoundarySeq, hasOlderTimelineRows = false, hostConnectionNotice,
    isLoadingOlderTimelineRows = false, isThreadTimelinePending, timelineError, loadingContent, leadingContent,
    trailingContent, computerUseWaits = false, editMessageBlockedReason, onLoadOlderRows, showOngoingIndicator,
    ongoingIndicatorLabel, ongoingIndicatorShimmer, isStopping = false, stoppingAnchorAt = 0,
    timelineErrorClassName = "mt-6 text-destructive", timelineRows, threadId, threadRuntimeDisplayStatus,
  } = props;

  const sysConfig = useSystemConfig();
  const liteMode = useLiteMode();
  const resolveUserAttachmentImageSrc = useCallback(
    (path: string, attachmentProjectId?: string) =>
      getLocalAttachmentPreviewSrc(path) ?? toUserAttachmentImageSrc(path, attachmentProjectId, threadId),
    [threadId],
  );

  const displayRows = useMemo(() => {
    const base = computerUseWaits
      ? timelineRows.filter((r) => r.kind !== "work" || r.status !== "pending" || !isComputerUseRow(r))
      : timelineRows;
    if (!isStopping || base.some((r) => r.kind === "system" && r.systemKind === "operation" && r.operationKind === "thread-interrupted")) {
      return base;
    }
    return [
      ...base,
      {
        id: `${threadId}:pending-stop`, threadId, turnId: null, sourceSeqStart: 0, sourceSeqEnd: 0,
        startedAt: stoppingAnchorAt, createdAt: stoppingAnchorAt, kind: "system" as const, systemKind: "operation" as const,
        operationKind: "thread-interrupted" as const, title: "Stop requested", detail: null, status: "pending" as const, completedAt: null,
      },
    ];
  }, [computerUseWaits, isStopping, stoppingAnchorAt, threadId, timelineRows]);

  // "No internet" stands in for "Working..." until it's back.
  const noInternet = useNoInternet(timelineRows.at(-1), showOngoingIndicator);
  const showThinking = activeThinking !== null && ongoingIndicatorLabel === undefined;
  const liveThinking = showsLiveThinking(useThreadProvider().providerId) && (sysConfig.data?.generalSettings?.showThinking ?? true);
  const thinkingText = showThinking && activeThinking.text.trim().length > 0
    ? activeThinking.text
    : liveThinking && showOngoingIndicator && ongoingIndicatorLabel === undefined ? latestThought(timelineRows) : undefined;
  // Nothing spins in Lite mode, so a timer shows that the agent isn't stuck.
  const workingSince = liteMode ? activeTurnStartedAt : undefined;
  const canLoadOlder = hasOlderTimelineRows && onLoadOlderRows !== undefined && !isThreadTimelinePending && !timelineError;

  return (
    <TimelineReasoningExpansionProvider key={threadId} liveThreadId={liveThinking ? threadId : undefined}>
      <ConversationTimeline className="flex-1">
        {leadingContent}
        {canLoadOlder ? (
          <OlderMessagesSentinel
            key={`context-boundary:${contextBoundarySeq}`}
            hasOlderTimelineRows={hasOlderTimelineRows}
            isLoadingOlderTimelineRows={isLoadingOlderTimelineRows}
            onLoadOlderRows={onLoadOlderRows}
          />
        ) : null}

        {isThreadTimelinePending ? (
          loadingContent ?? <PendingSkeleton />
        ) : timelineError ? (
          <TimelineStatusIndicator label="Failed to load timeline" className={timelineErrorClassName} />
        ) : displayRows.length > 0 ? (
          <MessageEditBlockedContext.Provider value={editMessageBlockedReason ?? null}>
            <ComputerUseWaitsContext.Provider value={computerUseWaits}>
              <ThreadTimelineRows
                canSpawnChild={props.canSpawnChild}
                threadOriginKind={props.threadOriginKind ?? null}
                onForkMessage={props.onForkMessage}
                onEditMessage={props.onEditMessage}
                inlineMessageEditor={props.inlineMessageEditor}
                onMessageAddToChat={props.onMessageAddToChat}
                onSendToMainMessage={props.onSendToMainMessage}
                onSelectionAddToChat={props.onSelectionAddToChat}
                consumerMessageActions={props.consumerMessageActions}
                includePluginMessageActions={props.includePluginMessageActions}
                onOpenLink={props.onOpenLink}
                onOpenLocalFileLink={props.onOpenLocalFileLink}
                onOpenPluginPanel={props.onOpenPluginPanel}
                onTitleAction={props.onTitleAction}
                projectId={props.projectId}
                resolveMentionLink={props.resolveMentionLink}
                resolveUserAttachmentImageSrc={resolveUserAttachmentImageSrc}
                hasOlderTimelineRows={hasOlderTimelineRows}
                isLoadingOlderTimelineRows={isLoadingOlderTimelineRows}
                onLoadOlderRows={onLoadOlderRows}
                timelineRows={displayRows}
                timelineNavigationTargetRowId={props.timelineNavigationTargetRowId}
                timelineWindowingEnabled={sysConfig.data?.experiments.timelineWindowing ?? true}
                threadId={threadId}
                threadRuntimeDisplayStatus={threadRuntimeDisplayStatus}
                unreadDividerAutoScroll={props.unreadDividerAutoScroll}
                unreadDividerPlacement={props.unreadDividerPlacement}
                workspaceRootPath={props.workspaceRootPath}
              />
            </ComputerUseWaitsContext.Provider>
          </MessageEditBlockedContext.Provider>
        ) : null}

        {!isThreadTimelinePending && !timelineError ? trailingContent : null}
        {!isThreadTimelinePending ? <UnsentVoiceMessages threadId={threadId} /> : null}
        {!isThreadTimelinePending && (threadRuntimeDisplayStatus === "idle" || threadRuntimeDisplayStatus === "error") ? (
          <>
            <WaitingWakes threadId={threadId} />
            <WaitingReport threadId={threadId} />
          </>
        ) : null}
        {/* Plugins draw one quiet line under the last message here (the Director's "can handle this"). */}
        <div className="contents" data-thread-timeline-end-slot={threadId} />
        {!isThreadTimelinePending && threadRuntimeDisplayStatus === "idle" ? <LoopOffer key={threadId} threadId={threadId} /> : null}
        {hostConnectionNotice ? (
          <TimelineStatusIndicator label={hostConnectionNotice.label} className={hostConnectionNotice.tone === "error" ? "mt-4 text-destructive" : "mt-4"} />
        ) : null}
        <HeightTransition visible={showOngoingIndicator && noInternet !== true}>
          <TimelineWorkingIndicator
            // Live thinking keeps one line for the whole turn, so each thought replaces the last one in place.
            key={showThinking && !liveThinking ? activeThinking.id : (ongoingIndicatorLabel ?? "working")}
            details={thinkingText}
            liveThinking={liveThinking}
            reasoningId={activeThinking?.id}
            isThinking={showThinking}
            label={ongoingIndicatorLabel}
            shimmer={ongoingIndicatorShimmer}
            startedAt={workingSince}
          />
        </HeightTransition>
        {showOngoingIndicator && !activeThinking ? <SlowAgentOffer threadId={threadId} rows={timelineRows} /> : null}
        {!isThreadTimelinePending && !timelineError ? props.lastLine : null}
      </ConversationTimeline>
    </TimelineReasoningExpansionProvider>
  );
}
