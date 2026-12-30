import type { ReactNode } from "react";
import { isRunningThreadRuntimeDisplayStatus } from "@cloudroom/client-core";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { ConversationTimeline } from "@/components/ui/conversation.js";
import { useThread } from "@/hooks/queries/thread-queries";
import { RoomHttpError } from "@/lib/net/sdk";
import { BackgroundCommandBubbles } from "../BackgroundCommandBubble.js";
// Imported via top-level entry paths so tests mocking those modules intercept cleanly.
import {
  ThreadTimelineSurface,
  type ThreadTimelineSurfaceProps,
} from "../ThreadTimelineSurface.js";
import {
  useThreadTimelineController,
  type UseThreadTimelineControllerResult,
} from "../useThreadTimelineController.js";

export interface ThreadTimelinePanelContentProps {
  isTurnSubmitting?: boolean;
  leadingContent?: ReactNode;
  onMessageAddToChat?: ThreadTimelineSurfaceProps["onMessageAddToChat"];
  onSelectionAddToChat?: ThreadTimelineSurfaceProps["onSelectionAddToChat"];
  consumerMessageActions?: ThreadTimelineSurfaceProps["consumerMessageActions"];
  includePluginMessageActions?: ThreadTimelineSurfaceProps["includePluginMessageActions"];
  onOpenLink?: ThreadTimelineSurfaceProps["onOpenLink"];
  onOpenLocalFileLink?: ThreadTimelineSurfaceProps["onOpenLocalFileLink"];
  projectId?: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  surfaceKey?: string;
  threadId: string;
  timeline?: UseThreadTimelineControllerResult;
  trailingContent?: ReactNode;
  computerUseWaits?: boolean;
  workspaceRootPath?: string;
}

export function ThreadTimelinePanelContent({
  isTurnSubmitting = false,
  leadingContent,
  onMessageAddToChat,
  onSelectionAddToChat,
  consumerMessageActions,
  includePluginMessageActions,
  onOpenLink,
  onOpenLocalFileLink,
  projectId,
  resolveMentionLink,
  surfaceKey,
  threadId,
  timeline,
  trailingContent,
  computerUseWaits,
  workspaceRootPath,
}: ThreadTimelinePanelContentProps) {
  const threadQuery = useThread(threadId);
  const owned = useThreadTimelineController({
    enabled: timeline === undefined,
    surfaceKey,
    threadId,
  });
  const ctrl = timeline ?? owned;

  if (
    threadQuery.error instanceof RoomHttpError &&
    threadQuery.error.status === 404
  ) {
    return (
      <ConversationTimeline className="flex-1">
        {leadingContent}
        <EmptyStatePanel className="mx-2 rounded-lg">
          This thread is no longer available.
        </EmptyStatePanel>
      </ConversationTimeline>
    );
  }

  const displayStatus = threadQuery.data?.runtime.displayStatus ?? "idle";
  const provisioning =
    displayStatus === "provisioning" || displayStatus === "starting";
  const hasBackground =
    ctrl.activeWorkflows.length > 0 ||
    ctrl.activeBackgroundCommands.length > 0 ||
    (threadQuery.data?.activeBackgroundAgentCount ?? 0) > 0;
  const bgOnlyLabel =
    displayStatus === "idle" && hasBackground
      ? "Background work running"
      : undefined;
  const indicatorLabel =
    displayStatus === "host-reconnecting"
      ? "Waiting for reconnection"
      : provisioning
        ? "Provisioning thread..."
        : bgOnlyLabel;
  const showIndicator =
    threadQuery.data?.status !== "stopping" &&
    (provisioning ||
      (!ctrl.timelineLoading &&
        (isTurnSubmitting ||
          isRunningThreadRuntimeDisplayStatus(displayStatus) ||
          bgOnlyLabel !== undefined)));

  return (
    <ThreadTimelineSurface
      activeThinking={ctrl.activeThinking}
      activeTurnStartedAt={ctrl.activeTurnStartedAt}
      contextBoundarySeq={ctrl.contextBoundarySeq}
      hasOlderTimelineRows={ctrl.hasOlderTimelineRows}
      isLoadingOlderTimelineRows={ctrl.isLoadingOlderTimelineRows}
      isThreadTimelinePending={
        ctrl.timelineLoading && ctrl.timelineRows.length === 0 && !showIndicator
      }
      timelineError={Boolean(ctrl.timelineError) && ctrl.timelineRows.length === 0}
      loadingContent={
        <div className="space-y-2 px-2 pt-2">
          <Skeleton className="h-4 w-3/4 rounded-sm" />
          <Skeleton className="h-4 w-2/3 rounded-sm" />
          <Skeleton className="h-4 w-1/2 rounded-sm" />
        </div>
      }
      leadingContent={leadingContent}
      onMessageAddToChat={onMessageAddToChat}
      onSelectionAddToChat={onSelectionAddToChat}
      consumerMessageActions={consumerMessageActions}
      includePluginMessageActions={includePluginMessageActions}
      onLoadOlderRows={ctrl.loadOlderTimelineRows}
      onOpenLink={onOpenLink}
      onOpenLocalFileLink={onOpenLocalFileLink}
      projectId={projectId}
      resolveMentionLink={resolveMentionLink}
      trailingContent={
        <>
          <BackgroundCommandBubbles rows={ctrl.activeBackgroundCommands} />
          {trailingContent}
        </>
      }
      computerUseWaits={computerUseWaits}
      showOngoingIndicator={showIndicator}
      ongoingIndicatorLabel={indicatorLabel}
      ongoingIndicatorShimmer={bgOnlyLabel === undefined}
      timelineErrorClassName="mx-2 mt-4 text-destructive"
      timelineRows={ctrl.timelineRows}
      threadId={threadId}
      threadRuntimeDisplayStatus={displayStatus}
      workspaceRootPath={workspaceRootPath}
    />
  );
}
