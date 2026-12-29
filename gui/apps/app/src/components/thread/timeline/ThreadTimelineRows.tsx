import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CSSProperties, ReactNode } from "react";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import { PublishPagesContext } from "@/components/ui/markdown-link-routing";
import { linkedPages } from "@/components/ui/markdown-local-file-link";
import { useCommandWaiting } from "@/hooks/queries/cloudroom-queries";
import { useIsCloudThread } from "@/hooks/queries/thread-queries";
import { localPages } from "@/lib/links/addresses";
import { useSlowRenderSpan } from "@/lib/perf";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { TimelineImageGallery } from "./TimelineImageGallery";
import type {
  PromptInput,
  ThreadOriginKind,
  ThreadRuntimeDisplayStatus,
} from "@cloudroom/domain";
import type {
  ThreadConversationOutlineResponse,
  TimelineParentChange,
  TimelineRow,
  TimelineSystemOperationKind,
} from "@cloudroom/server-contract";
import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import {
  activityIntentTitleGlyph,
  analyzeComputerUseChapter,
  assertNever,
  buildTimelineActivityIntentTitles,
  buildTimelineRowTitle,
  buildTimelineViewRows,
  createTimelineViewRowsCache,
  findActiveComputerUseChapterId,
  findActiveLatestBundleId,
  isComputerUseRow,
  workRowGlyph,
  workRowPluginGlyph,
  workRowPresentation,
  type BuildTimelineRowTitleOptions,
  type BuildTimelineViewRowsOptions,
  type ThreadTimelineViewRow,
  type TimelineActivityIntentTitle,
  type TimelineTitle,
  type TimelineViewTurnRow,
  type TimelineViewWorkRow,
  type TimelineWorkSummaryRow,
} from "@cloudroom/thread-view";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  collectTimelineAutoExpansionRowIds,
  isNonExpandableSummary,
  isRowExpandable,
  getThreadRoutePath,
} from "@cloudroom/client-core";
import { isRunningThreadRuntimeDisplayStatus } from "@cloudroom/client-core";
import type {
  ThreadTimelineAddToChatHandler,
  ThreadTimelineAddToChatSource,
  ThreadTimelineEditMessageHandler,
  ThreadTimelineInlineMessageEditor,
  ThreadTimelineForkMessageHandler,
  ThreadTimelineSendToMainMessageHandler,
  ThreadTimelineLinkHandler,
  ThreadTimelineLocalFileLinkHandler,
  ThreadTimelineOpenPluginPanelHandler,
  ThreadTimelineImageViewSrcResolver,
  ThreadTimelineConsumerMessageAction,
  ThreadTimelinePluginMessageAction,
  ThreadTimelineUnreadDividerPlacement,
  UserAttachmentImageSrcResolver,
} from "./types.js";
import { ConversationMessageContent } from "./ConversationMessageContent.js";
import {
  MessageColumnWidthContext,
  useMeasuredWidth,
} from "./MessageActionBar.js";
import { TimelineSelectionMenu } from "./TimelineSelectionMenu.js";
import type { MessageProseSelection } from "./SelectableMessageProse.js";
import { TimelineReasoningDetail } from "./TimelineReasoningDetail.js";
import { ComputerUseChapterRow } from "./ComputerUseChapterRow.js";
import { ExpandableTimelineRow } from "./ExpandableTimelineRow.js";
import { CpuOffer } from "./CpuOffer.js";
import { GpuOffer } from "./GpuOffer.js";
import {
  MemoryOffer,
  MemoryOfferProvider,
  useMemoryOffer,
} from "./MemoryOffer.js";
import { GoogleVerifyRow, isGoogleVerifyRow } from "./GoogleVerifyRow.js";
import {
  ProviderCliProblemRow,
  providerCliProblem,
} from "./ProviderCliProblemRow.js";
import {
  NeverStopReturnRow,
  PlanLimitAccountSwitchedRow,
  PlanLimitPastRow,
  PlanLimitRow,
  PlanLimitSwitchedRow,
} from "./PlanLimitRow.js";
import {
  AgentSwitchRow,
  agentSwitchOf,
  findWaitingAgentSwitchRowId,
  WaitingAgentSwitchRowIdContext,
} from "./AgentSwitchRow.js";
import { OutageRow } from "./OutageRow.js";
import { isOfflineRow, OfflineRow } from "./OfflineRow.js";
import {
  findLatestLocalModelErrorRowId,
  isLocalModelLoadErrorRow,
  LatestLocalModelErrorRowIdContext,
  LocalModelErrorRow,
} from "./LocalModelErrorRow.js";
import { isBackgroundCommandTaskType } from "@cloudroom/domain";
import { BackgroundCommandBubble } from "./BackgroundCommandBubble.js";
import { LoopRunMarker, loopRun } from "./LoopRunMarker.js";
import { RepoSyncRow, repoSyncNote } from "./RepoSyncRow.js";
import { SandboxResizeNotice, sandboxResize } from "./SandboxResizeNotice.js";
import { CreditRefundNotice } from "./CreditRefundNotice.js";
import {
  HermesLoginRow,
  hermesLoginRow,
  CloudLoginRow,
  cloudLoginRowProvider,
  failedStart,
  findLatestCloudLoginRowId,
  hasNewerStart,
  NewerStartContext,
  LatestCloudLoginRowIdContext,
  ThreadRunningContext,
} from "./CloudLoginRow.js";
import {
  ErrorRecoveryRow,
  findLatestErrorRecoveryRowId,
  LatestErrorRecoveryRowIdContext,
  matchErrorRecovery,
} from "./ErrorRecoveryRow.js";
import {
  AuthFailureRow,
  findLatestAuthFailureRowId,
  isAuthFailureRow,
  LatestAuthFailureRowIdContext,
} from "./AuthFailureRow.js";
import {
  LatestPlanLimitRowIdContext,
  findLatestPlanLimitRowId,
} from "./plan-limit-agents.js";
import {
  TimelineLeadingIcon,
  TimelineStaticRowHeader,
  timelineRowHorizontalPaddingClassName,
  type TimelineRowHorizontalPadding,
} from "./TimelineRowHeader.js";
import {
  TimelineTitleView,
  type TimelineTitleActionResolver,
  type TimelineTitleLinkResolver,
} from "./TimelineTitleView.js";
import { WorkRowBody } from "./TimelineRowDetails.js";
import { TimelineDetailScroll } from "./TimelineDetailScroll.js";
import { Button } from "@cloudroom/shared-ui/button";
import { AutoHeightContainer } from "../../ui/height-transition.js";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { presentationTintStyle } from "./presentation-display.js";
import { usePluginIconUrl } from "@/lib/plugins/branding";
import {
  PluginTimelineRendererBody,
  isPluginRenderableWorkRow,
  usePluginTimelineRenderer,
} from "./PluginTimelineRendererBody.js";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import {
  TimelineScrollRestoreRowIdContext,
  useBottomAnchoredScroll,
} from "@/components/ui/bottom-anchored-scroll-body.js";
import {
  collectSearchedMessageAncestorRowIds,
  readSearchMessageTarget,
  useScrollToSearchedMessage,
} from "./useScrollToSearchedMessage.js";
import {
  joinSignatureParts,
  timelineRowRenderSignature,
  timelineRowsSignature,
} from "@cloudroom/client-core";
import {
  TOP_LEVEL_TIMELINE_ROW_INTRINSIC_SIZE_CLASS_NAME,
  timelineRowContainmentStyle,
  useArmTopLevelTimelineRowContainment,
} from "./timeline-row-containment.js";
import { NESTED_TIMELINE_GROUP_LINE_CLASS_NAME } from "./timeline-nested-group-line.js";
import { recordThreadScrollEvent } from "@/lib/perf";
import {
  fetchThreadConversationOutline,
  useThreadTimelineTurnSummaryDetails,
} from "@/hooks/queries/thread-queries";
import {
  threadConversationOutlineQueryKey,
  type ThreadTimelineTurnSummaryDetailsQueryIdentity,
} from "@/hooks/queries/query-keys";
import {
  EMPTY_PLUGIN_SLOT_SNAPSHOT,
  getPluginSlotSnapshot,
  subscribePluginSlots,
  type PluginMessageActionSlot,
} from "@/lib/plugins/slots";
import { runPluginMessageAction } from "@/lib/plugins/message-actions";
import {
  buildMessageDirectiveRegistry,
  MessageDirectiveRegistryProvider,
} from "@/components/ui/markdown-message-directives.js";
import {
  TimelineWindowedItemsLoader,
  TimelineWindowingMeasurementsContext,
  TimelineWindowingScrollRootContext,
  type TimelineWindowedItemRenderState,
} from "./TimelineWindowedItemsLoader.js";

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

/** Returns the number at once when known, else a promise from the server outline. */
type ResolveMessageNumber = (
  rowId: string,
) => number | null | Promise<number | null>;

interface TimelineRendererStaticContextValue {
  canSpawnChild: boolean;
  getViewRows: GetTimelineViewRows;
  resolveMessageNumber: ResolveMessageNumber;
  onForkMessage: ThreadTimelineForkMessageHandler | undefined;
  onEditMessage: ThreadTimelineEditMessageHandler | undefined;
  inlineMessageEditor: ThreadTimelineInlineMessageEditor | undefined;
  onMessageAddToChat: ThreadTimelineAddToChatHandler | undefined;
  onSendToMainMessage: ThreadTimelineSendToMainMessageHandler | undefined;
  onSelectionAddToChat: ThreadTimelineAddToChatHandler | undefined;
  pluginMessageActions: readonly PluginMessageActionSlot[];
  consumerMessageActions: readonly ThreadTimelineConsumerMessageAction[];
  reportProseSelection:
    | ((
        rowId: string,
        selection: MessageProseSelection | null,
        message: ThreadChatMessageReference,
      ) => void)
    | undefined;
  threadOriginKind: ThreadOriginKind | null;
  onOpenLink: ThreadTimelineLinkHandler | undefined;
  onOpenLocalFileLink: ThreadTimelineLocalFileLinkHandler | undefined;
  onOpenPluginPanel: ThreadTimelineOpenPluginPanelHandler | undefined;
  onTitleAction: TimelineTitleActionResolver | undefined;
  projectId: string | undefined;
  resolveImageViewSrc: ThreadTimelineImageViewSrcResolver | undefined;
  resolveMentionLink: PromptMentionLinkResolver | undefined;
  resolveSegmentLinkHref: TimelineTitleLinkResolver | undefined;
  resolveUserAttachmentImageSrc: UserAttachmentImageSrcResolver | undefined;
  threadId: string | undefined;
  workspaceRootPath: string | undefined;
}

interface TimelineTurnStateContextValue {
  initialAutoExpandedRowIds: ReadonlySet<string>;
  liveAutoExpandedRowIds: ReadonlySet<string>;
  terminalAutoExpandedRowIds: ReadonlySet<string>;
}

interface TimelineRowsListProps {
  compactActivityIntents: boolean;
  hasOlderTimelineRows?: boolean;
  isLoadingOlderTimelineRows?: boolean;
  navigationTargetRowId?: string | null;
  onLoadOlderRows?: () => Promise<void> | void;
  rows: readonly ThreadTimelineViewRow[];
  scopeActive: boolean;
  showAssistantMessageActions: boolean;
  spacing: TimelineRowsListSpacing;
  className?: string;
  unreadDividerAutoScroll: boolean;
  unreadDividerPlacement: ThreadTimelineUnreadDividerPlacement | null;
}

interface TimelineUnreadDividerProps {
  autoScroll: boolean;
  claimAutoScroll: () => boolean;
}

interface TimelineRowViewProps {
  activeComputerUseChapterId: string | null;
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  isFinalAssistantMessage?: boolean;
  row: ThreadTimelineViewRow;
  scopeActive: boolean;
  showAssistantMessageActions: boolean;
  spacing: TimelineRowsListSpacing;
}

interface TimelineExpandableRowViewProps {
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  scopeActive: boolean;
  showAssistantMessageActions: boolean;
  title: TimelineTitle;
  horizontalPadding: TimelineRowHorizontalPadding;
  row: Exclude<ThreadTimelineViewRow, { kind: "conversation" }>;
}

interface TimelineExpandableBodyProps {
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  row: ThreadTimelineViewRow;
  showAssistantMessageActions: boolean;
}

interface TurnRowBodyProps {
  compactActivityIntents: boolean;
  row: TimelineViewTurnRow;
  showAssistantMessageActions: boolean;
}

interface TimelineSystemDetailBlockProps {
  detail: string;
  streaming: boolean;
}

interface BuildTimelineRowsListItemsArgs {
  rows: readonly ThreadTimelineViewRow[];
  scopeActive: boolean;
  unreadDividerPlacement: ThreadTimelineUnreadDividerPlacement | null;
}

interface FindUnreadDividerIndexArgs {
  rows: readonly ThreadTimelineViewRow[];
  unreadDividerPlacement: ThreadTimelineUnreadDividerPlacement | null;
}

interface IsUnreadDividerCandidateAfterCutoffArgs {
  cutoffAt: number;
  row: ThreadTimelineViewRow;
}

interface ActiveSummaryTreatmentArgs {
  activeLatestBundleId: string | null;
  row: ThreadTimelineViewRow;
  scopeActive: boolean;
}

interface TimelineRowTitleRenderStateArgs extends ActiveSummaryTreatmentArgs {
  compactActivityIntents: boolean;
  waitsForComputer: boolean;
}

type TimelineConversationViewRow = Extract<
  ThreadTimelineViewRow,
  { kind: "conversation" }
>;

type TimelineRowTitleRenderState =
  | {
      kind: "compact-activity-intents";
      titles: readonly TimelineActivityIntentTitle[];
    }
  | {
      kind: "row-title";
      title: TimelineTitle;
    };

type TimelineRowsListSpacing = "top-level" | "nested" | "bundle";
type TimelineRawRows = readonly TimelineRow[];
type GetTimelineViewRows = (
  rows: TimelineRawRows,
  options?: BuildTimelineViewRowsOptions,
) => ThreadTimelineViewRow[];
type TimelineRowsListItem =
  | {
      kind: "row";
      row: ThreadTimelineViewRow;
    }
  | {
      kind: "unread-divider";
      id: "thread-unread-divider";
    }
  | {
      kind: "warning-group";
      id: string;
      rows: readonly ThreadTimelineViewRow[];
    };

interface ConversationRowProps {
  isFinalAssistantMessage?: boolean;
  row: TimelineConversationViewRow;
  showAssistantMessageActions: boolean;
}

interface ConversationRowContentProps extends ConversationRowProps {
  isLatestMessage: boolean;
  mobileActionDisplay: "inline" | "overflow";
  streaming: boolean;
}

const TimelineRendererStaticContext =
  createContext<TimelineRendererStaticContextValue | null>(null);
const TimelineTurnStateContext =
  createContext<TimelineTurnStateContextValue | null>(null);
const LatestActionableAssistantMessageIdContext = createContext<string | null>(
  null,
);
const LatestActionableUserMessageIdContext = createContext<string | null>(null);
const LatestConversationRowIdContext = createContext<string | null>(null);
const StreamingAssistantMessageIdContext = createContext<string | null>(null);
const CommandWaitingContext = createContext(false);
const PagesContext = createContext<ReturnType<typeof findPages> | null>(null);
const EMPTY_ROW_ID_SET: ReadonlySet<string> = new Set<string>();
const TimelineSearchExpansionContext =
  createContext<ReadonlySet<string>>(EMPTY_ROW_ID_SET);
const TimelineWindowingEnabledContext = createContext(false);
const TIMELINE_TERMINAL_EXPANSION_RETENTION = 24;

function outlineMessageNumber(
  outline: ThreadConversationOutlineResponse,
  rowId: string,
): number | null {
  const index = outline.items.findIndex((item) => item.id === rowId);
  return index === -1 ? null : index + 1;
}

/**
 * Numbers top-level user and agent messages from 1, like the server outline.
 * Asks the outline when older messages are not loaded yet.
 */
function useMessageNumberResolver({
  hasOlderTimelineRows,
  threadId,
  timelineRows,
}: {
  hasOlderTimelineRows: boolean;
  threadId: string | undefined;
  timelineRows: readonly TimelineRow[];
}): ResolveMessageNumber {
  const queryClient = useQueryClient();
  const latestRef = useRef({ hasOlderTimelineRows, threadId, timelineRows });
  useLayoutEffect(() => {
    latestRef.current = { hasOlderTimelineRows, threadId, timelineRows };
  });
  return useCallback(
    (rowId) => {
      const latest = latestRef.current;
      if (!latest.hasOlderTimelineRows || latest.threadId === undefined) {
        const index = latest.timelineRows
          .filter((row) => row.kind === "conversation")
          .findIndex((row) => row.id === rowId);
        return index === -1 ? null : index + 1;
      }
      const outlineThreadId = latest.threadId;
      // Numbers of existing messages never change, so any cached outline that has the row is good.
      const cachedOutline =
        queryClient.getQueryData<ThreadConversationOutlineResponse>(
          threadConversationOutlineQueryKey(outlineThreadId),
        );
      const cachedNumber =
        cachedOutline === undefined
          ? null
          : outlineMessageNumber(cachedOutline, rowId);
      if (cachedNumber !== null) return cachedNumber;
      return fetchThreadConversationOutline(queryClient, outlineThreadId)
        .then(
          (outline) =>
            outlineMessageNumber(outline, rowId) ??
            fetchThreadConversationOutline(
              queryClient,
              outlineThreadId,
              0,
            ).then((freshOutline) => outlineMessageNumber(freshOutline, rowId)),
        )
        .catch(() => null);
    },
    [queryClient],
  );
}

function addMessageToChatHandler(
  handler: ThreadTimelineAddToChatHandler | undefined,
  rowId: string,
  resolveMessageNumber: ResolveMessageNumber,
): ThreadTimelineAddToChatHandler | undefined {
  if (handler === undefined) return undefined;
  return (text, attachments) => {
    const messageNumber = resolveMessageNumber(rowId);
    handler(
      text,
      attachments,
      messageNumber instanceof Promise
        ? { messageNumber: null, pendingMessageNumber: messageNumber }
        : { messageNumber },
    );
  };
}

function useTimelineRendererStaticContext(): TimelineRendererStaticContextValue {
  const context = useContext(TimelineRendererStaticContext);
  if (!context) {
    throw new Error("Thread timeline renderer context is missing");
  }
  return context;
}

function useTimelineTurnStateContext(): TimelineTurnStateContextValue {
  const context = useContext(TimelineTurnStateContext);
  if (!context) {
    throw new Error("Thread timeline turn-state context is missing");
  }
  return context;
}

function timelineRowTitleRenderStateKey({
  activeLatestBundleId,
  compactActivityIntents,
  row,
  scopeActive,
  waitsForComputer,
}: TimelineRowTitleRenderStateArgs): string {
  return joinSignatureParts([
    timelineRowRenderSignature(row),
    compactActivityIntents,
    scopeActive,
    activeLatestBundleId === row.id,
    waitsForComputer,
  ]);
}

function buildTimelineRowTitleRenderState({
  activeLatestBundleId,
  compactActivityIntents,
  row,
  scopeActive,
  waitsForComputer,
}: TimelineRowTitleRenderStateArgs): TimelineRowTitleRenderState {
  if (compactActivityIntents && shouldRenderCompactActivityIntentRows(row)) {
    const titles = buildTimelineActivityIntentTitles(row);
    if (titles.length > 0) {
      return {
        kind: "compact-activity-intents",
        titles,
      };
    }
  }

  const title = buildTimelineRowTitle(row, {
    ...timelineRowTitleOptions({
      activeLatestBundleId,
      row,
      scopeActive,
    }),
    waitsForComputer,
  });
  return {
    kind: "row-title",
    title,
  };
}

const TITLE_RENDER_STATE_CACHE_LIMIT = 512;
const titleRenderStateCache = new Map<string, TimelineRowTitleRenderState>();

function getTimelineRowTitleRenderState(
  args: TimelineRowTitleRenderStateArgs,
): TimelineRowTitleRenderState {
  const key = timelineRowTitleRenderStateKey(args);
  const cached = titleRenderStateCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const state = buildTimelineRowTitleRenderState(args);
  if (titleRenderStateCache.size >= TITLE_RENDER_STATE_CACHE_LIMIT) {
    const oldestKey = titleRenderStateCache.keys().next().value;
    if (oldestKey !== undefined) {
      titleRenderStateCache.delete(oldestKey);
    }
  }
  titleRenderStateCache.set(key, state);
  return state;
}

function areTimelineRowViewPropsEqual(
  previous: TimelineRowViewProps,
  next: TimelineRowViewProps,
): boolean {
  return (
    previous.compactActivityIntents === next.compactActivityIntents &&
    previous.isFinalAssistantMessage === next.isFinalAssistantMessage &&
    previous.scopeActive === next.scopeActive &&
    previous.showAssistantMessageActions === next.showAssistantMessageActions &&
    previous.spacing === next.spacing &&
    previous.activeComputerUseChapterId === next.activeComputerUseChapterId &&
    previous.activeLatestBundleId === next.activeLatestBundleId &&
    (previous.row === next.row ||
      timelineRowRenderSignature(previous.row) ===
        timelineRowRenderSignature(next.row))
  );
}

function areTimelineExpandableRowViewPropsEqual(
  previous: TimelineExpandableRowViewProps,
  next: TimelineExpandableRowViewProps,
): boolean {
  return (
    previous.activeLatestBundleId === next.activeLatestBundleId &&
    previous.compactActivityIntents === next.compactActivityIntents &&
    previous.scopeActive === next.scopeActive &&
    previous.showAssistantMessageActions === next.showAssistantMessageActions &&
    previous.title === next.title &&
    previous.horizontalPadding === next.horizontalPadding &&
    (previous.row === next.row ||
      timelineRowRenderSignature(previous.row) ===
        timelineRowRenderSignature(next.row))
  );
}

function areReadonlySetsEqual(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }
  return true;
}

function useStableReadonlySet(
  values: ReadonlySet<string>,
): ReadonlySet<string> {
  const [stable, setStable] = useState(values);
  if (!areReadonlySetsEqual(stable, values)) {
    setStable(values);
    return values;
  }
  return stable;
}

function mergeTerminalExpansionIds(
  previous: ReadonlySet<string>,
  frontier: ReadonlySet<string>,
): ReadonlySet<string> {
  if (frontier.size === 0) return previous;
  const accumulated = new Set(previous);
  for (const id of frontier) {
    accumulated.delete(id);
    accumulated.add(id);
  }
  while (accumulated.size > TIMELINE_TERMINAL_EXPANSION_RETENTION) {
    const oldestId = accumulated.values().next().value;
    if (oldestId === undefined) break;
    accumulated.delete(oldestId);
  }
  return accumulated;
}

function useTimelineSearchExpansionRowIds(
  rows: readonly ThreadTimelineViewRow[],
): ReadonlySet<string> {
  const inheritedRowIds = useContext(TimelineSearchExpansionContext);
  const { threadId } = useTimelineRendererStaticContext();
  const location = useLocation();
  return useMemo(() => {
    const target = readSearchMessageTarget(location.state);
    if (target === null) {
      return inheritedRowIds;
    }
    if (
      threadId !== undefined &&
      target.threadId !== null &&
      target.threadId !== threadId
    ) {
      return inheritedRowIds;
    }
    const localRowIds = collectSearchedMessageAncestorRowIds(rows, target.seq);
    if (localRowIds.size === 0) {
      return inheritedRowIds;
    }
    const combinedRowIds = new Set<string>(inheritedRowIds);
    for (const id of localRowIds) {
      combinedRowIds.add(id);
    }
    return combinedRowIds;
  }, [inheritedRowIds, location.state, rows, threadId]);
}

function timelineHeightSnapRevision(rows: readonly TimelineRow[]): string {
  const firstRowId = rows[0]?.id;

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.kind === "turn") {
      return joinSignatureParts([
        firstRowId,
        row.id,
        row.sourceSeqStart,
        row.sourceSeqEnd,
      ]);
    }
  }
  return joinSignatureParts([firstRowId, "active"]);
}

const TIMELINE_VIEW_ROWS_CACHE_LIMIT = 24;
const timelineViewRowsCacheByThread = new Map<
  string,
  ReturnType<typeof createTimelineViewRowsCache>
>();

function getSharedTimelineViewRowsCache(
  threadId: string,
): ReturnType<typeof createTimelineViewRowsCache> {
  const existing = timelineViewRowsCacheByThread.get(threadId);
  if (existing !== undefined) {
    timelineViewRowsCacheByThread.delete(threadId);
    timelineViewRowsCacheByThread.set(threadId, existing);
    return existing;
  }
  const created = createTimelineViewRowsCache();
  timelineViewRowsCacheByThread.set(threadId, created);
  if (timelineViewRowsCacheByThread.size > TIMELINE_VIEW_ROWS_CACHE_LIMIT) {
    const oldestKey = timelineViewRowsCacheByThread.keys().next().value;
    if (oldestKey !== undefined) {
      timelineViewRowsCacheByThread.delete(oldestKey);
    }
  }
  return created;
}

function useTimelineViewRowsCache(
  threadId: string | undefined,
): GetTimelineViewRows {
  const fallbackCacheRef = useRef<ReturnType<
    typeof createTimelineViewRowsCache
  > | null>(null);
  return useCallback<GetTimelineViewRows>(
    (rawRows, options) => {
      let cache =
        threadId !== undefined
          ? getSharedTimelineViewRowsCache(threadId)
          : fallbackCacheRef.current;
      if (cache === null) {
        cache = createTimelineViewRowsCache();
        fallbackCacheRef.current = cache;
      }
      return buildTimelineViewRows(rawRows, { ...options, cache });
    },
    [threadId],
  );
}

function shouldRenderCompactActivityIntentRows(
  row: ThreadTimelineViewRow,
): row is Extract<TimelineViewWorkRow, { workKind: "command" }> {
  return (
    row.kind === "work" &&
    row.workKind === "command" &&
    row.approvalStatus === null
  );
}

function isActiveLatestBundleSummary({
  activeLatestBundleId,
  row,
  scopeActive,
}: ActiveSummaryTreatmentArgs): boolean {
  return (
    row.kind === "bundle-summary" &&
    scopeActive &&
    row.id === activeLatestBundleId
  );
}

function timelineRowTitleOptions({
  activeLatestBundleId,
  row,
  scopeActive,
}: ActiveSummaryTreatmentArgs): BuildTimelineRowTitleOptions {
  const useActiveBundleLabel = isActiveLatestBundleSummary({
    activeLatestBundleId,
    row,
    scopeActive,
  });
  return {
    summaryStyle: row.kind === "step-summary" ? "background" : "bundle",
    workStyle: row.kind === "work" && row.inClosedStep ? "summary" : "default",
    isActiveLatestBundle: useActiveBundleLabel,
  };
}

function timelineRowHorizontalPadding(
  spacing: TimelineRowsListSpacing,
): TimelineRowHorizontalPadding {
  switch (spacing) {
    case "top-level":
    case "nested":
      return "default";
    case "bundle":
      return "flush";
  }
}

function timelineRowsListGapClassName(
  spacing: TimelineRowsListSpacing,
): string {
  switch (spacing) {
    case "top-level":
    case "nested":
      return "gap-2";
    case "bundle":
      return "gap-0";
  }
}

function isForkSeedAnchorRow(row: TimelineConversationViewRow): boolean {
  return (
    row.role === "user" &&
    row.initiator === "agent" &&
    row.senderThreadId !== null &&
    row.turnId === null
  );
}

function findLastConversationRowId(
  rows: readonly ThreadTimelineViewRow[],
): string | null {
  let lastRowId: string | null = null;
  const visitRows = (candidateRows: readonly ThreadTimelineViewRow[]): void => {
    for (const row of candidateRows) {
      if (row.kind === "conversation") {
        lastRowId = row.id;
        continue;
      }
      if (row.kind === "turn" && row.children !== null) {
        visitRows(row.children);
      }
    }
  };
  visitRows(rows);
  return lastRowId;
}

/** The newest reply in which `find` finds pages. */
function findReply(
  rows: readonly ThreadTimelineViewRow[],
  find: (text: string) => string[],
): { row: ThreadTimelineViewRow; links: string[] } | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "turn" && row.children !== null) {
      const found = findReply(row.children, find);
      if (found) return found;
    } else if (row.kind === "conversation" && row.role === "assistant") {
      const links = find(row.text);
      if (links.length > 0) return { row, links };
    }
  }
  return null;
}

/** What the Publish pill may go on, by reply: the localhost pages of the newest one that links to any (in a Cloud thread,
 *  its sandbox's preview links), and the HTML files of the newest one that links to those. Newest first. */
function findPages(
  rows: readonly ThreadTimelineViewRow[],
  cloud: boolean | undefined,
) {
  const replies = [
    findReply(rows, (text) => localPages(text, cloud)),
    findReply(rows, linkedPages),
  ]
    .flatMap((reply) => reply ?? [])
    .sort((a, b) => b.row.sourceSeqStart - a.row.sourceSeqStart);
  const pages = replies.flatMap((reply) => reply.links);
  return new Map(
    replies.map(({ row: { id, threadId } }) => [
      id,
      {
        threadId,
        pages,
        links: replies.flatMap((reply) => (reply.row.id === id ? reply.links : [])),
      },
    ]),
  );
}

function findLastActionableAssistantMessageId(
  rows: readonly ThreadTimelineViewRow[],
): string | null {
  let lastMessageId: string | null = null;

  const visitRows = (candidateRows: readonly ThreadTimelineViewRow[]): void => {
    for (const row of candidateRows) {
      if (row.kind === "conversation") {
        if (row.role === "assistant") {
          lastMessageId = row.id;
        }
        continue;
      }

      if (
        row.kind === "turn" &&
        row.status === "pending" &&
        row.children !== null
      ) {
        visitRows(row.children);
      }
    }
  };

  visitRows(rows);
  return lastMessageId;
}

export function findStreamingAssistantMessageId(
  rows: readonly ThreadTimelineViewRow[],
): string | null {
  let candidateRows: readonly ThreadTimelineViewRow[] = rows;
  for (;;) {
    const lastRow = candidateRows[candidateRows.length - 1];
    if (lastRow === undefined) {
      return null;
    }
    if (lastRow.kind === "conversation") {
      return lastRow.role === "assistant" ? lastRow.id : null;
    }
    if (
      lastRow.kind === "turn" &&
      lastRow.status === "pending" &&
      lastRow.children !== null
    ) {
      candidateRows = lastRow.children;
      continue;
    }
    if (
      lastRow.kind === "work" &&
      lastRow.workKind === "delegation" &&
      lastRow.status === "pending"
    ) {
      candidateRows = lastRow.childRows;
      continue;
    }
    return null;
  }
}

function findLastActionableUserMessageId(
  rows: readonly ThreadTimelineViewRow[],
  canAddAttachments: boolean,
): string | null {
  let lastMessageId: string | null = null;

  const visitRows = (candidateRows: readonly ThreadTimelineViewRow[]): void => {
    for (const row of candidateRows) {
      if (row.kind === "conversation") {
        const hasReusableAttachment =
          row.role === "user" &&
          ((row.attachments?.localFilePaths.length ?? 0) > 0 ||
            (row.attachments?.localImagePaths.length ?? 0) > 0);
        if (
          row.role === "user" &&
          row.initiator === "user" &&
          (row.text.trim().length > 0 ||
            (canAddAttachments && hasReusableAttachment))
        ) {
          lastMessageId = row.id;
        }
        continue;
      }

      if (
        row.kind === "turn" &&
        row.status === "pending" &&
        row.children !== null
      ) {
        visitRows(row.children);
      }
    }
  };

  visitRows(rows);
  return lastMessageId;
}

const EMPTY_CONSUMER_MESSAGE_ACTIONS: readonly ThreadTimelineConsumerMessageAction[] =
  [];

function buildRowPluginMessageActions(args: {
  slots: readonly PluginMessageActionSlot[];
  timelineThreadId: string | undefined;
  message: ThreadChatMessageReference;
  selectedText?: string;
  openThreadPanel: ThreadTimelineOpenPluginPanelHandler | undefined;
}): readonly ThreadTimelinePluginMessageAction[] | undefined {
  const { slots, timelineThreadId, message, selectedText, openThreadPanel } =
    args;
  if (timelineThreadId === undefined || slots.length === 0) {
    return undefined;
  }
  return slots.map((slot) => ({
    key: `${slot.pluginId}/${slot.id}/${slot.generation}`,
    pluginId: slot.pluginId,
    icon: slot.icon ?? null,
    label: slot.title,
    onSelect: () =>
      runPluginMessageAction({
        slot,
        threadId: timelineThreadId,
        message,
        selectedText,
        openThreadPanel,
      }),
  }));
}

function buildRowConsumerMessageActions(args: {
  actions: readonly ThreadTimelineConsumerMessageAction[];
  message: ThreadChatMessageReference;
}): readonly ThreadTimelinePluginMessageAction[] {
  const { actions, message } = args;
  return actions
    .filter(
      (action) =>
        action.roles === undefined || action.roles.includes(message.role),
    )
    .map((action) => ({
      key: `consumer/${action.id}`,
      pluginId: action.pluginId,
      icon: action.icon,
      label: action.label,
      onSelect: () => {
        const warn = (error: unknown) => {
          console.warn(
            `ThreadChat messageAction "${action.id}" failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        };
        try {
          const result = action.run(message);
          if (result instanceof Promise) {
            result.catch(warn);
          }
        } catch (error) {
          warn(error);
        }
      },
    }));
}

function ConversationRow({
  isFinalAssistantMessage,
  row,
  showAssistantMessageActions,
}: ConversationRowProps) {
  const latestActionableAssistantMessageId = useContext(
    LatestActionableAssistantMessageIdContext,
  );
  const latestActionableUserMessageId = useContext(
    LatestActionableUserMessageIdContext,
  );
  const latestConversationRowId = useContext(LatestConversationRowIdContext);
  const streamingAssistantMessageId = useContext(
    StreamingAssistantMessageIdContext,
  );
  const latestActionableMessageId =
    row.role === "user"
      ? latestActionableUserMessageId
      : latestActionableAssistantMessageId;
  const pages = useContext(PagesContext);
  return (
    <PublishPagesContext.Provider value={pages?.get(row.id) ?? null}>
      <ConversationRowContent
        isFinalAssistantMessage={isFinalAssistantMessage}
        isLatestMessage={row.id === latestConversationRowId}
        row={row}
        showAssistantMessageActions={showAssistantMessageActions}
        mobileActionDisplay={
          row.id === latestActionableMessageId ? "inline" : "overflow"
        }
        streaming={
          row.role === "assistant" && row.id === streamingAssistantMessageId
        }
      />
    </PublishPagesContext.Provider>
  );
}

function InlineMessageEditorHost({
  editor,
}: {
  editor: ThreadTimelineInlineMessageEditor;
}) {
  const setHostElement = useCallback(
    (element: HTMLDivElement | null) => {
      editor.onHostElementChange(element);
    },
    [editor],
  );
  return (
    <div className="ml-auto w-full max-w-[70%] max-md:max-w-full">
      <div
        ref={setHostElement}
        data-sent-message-inline-editor-host=""
      />
    </div>
  );
}

const ConversationRowContent = memo(function ConversationRowContent({
  isFinalAssistantMessage,
  isLatestMessage,
  row,
  showAssistantMessageActions,
  mobileActionDisplay,
  streaming,
}: ConversationRowContentProps) {
  const {
    canSpawnChild,
    inlineMessageEditor,
    onEditMessage,
    onForkMessage,
    onMessageAddToChat,
    onSendToMainMessage,
    onSelectionAddToChat,
    pluginMessageActions,
    consumerMessageActions,
    reportProseSelection,
    resolveMessageNumber,
    threadOriginKind,
    onOpenLink,
    onOpenLocalFileLink,
    onOpenPluginPanel,
    onTitleAction,
    projectId,
    resolveMentionLink,
    resolveSegmentLinkHref,
    resolveUserAttachmentImageSrc,
    threadId,
    workspaceRootPath,
  } = useTimelineRendererStaticContext();
  if (
    row.role === "user" &&
    inlineMessageEditor !== undefined &&
    inlineMessageEditor.messageId === row.id
  ) {
    return <InlineMessageEditorHost editor={inlineMessageEditor} />;
  }
  const messageReference: ThreadChatMessageReference = {
    id: row.id,
    threadId: row.threadId,
    role: row.role,
    text: row.text,
    sourceSeqEnd: row.sourceSeqEnd,
    experimental_messageSeq: row.sourceSeqEnd,
  };
  const rowSlotActions = buildRowPluginMessageActions({
    slots: pluginMessageActions,
    timelineThreadId: threadId,
    message: messageReference,
    openThreadPanel: onOpenPluginPanel,
  });
  const rowConsumerActions =
    consumerMessageActions.length === 0
      ? []
      : buildRowConsumerMessageActions({
          actions: consumerMessageActions,
          message: messageReference,
        });
  const rowPluginActions =
    rowConsumerActions.length === 0
      ? rowSlotActions
      : [...(rowSlotActions ?? []), ...rowConsumerActions];
  const loop = row.role === "user" ? loopRun(row.text) : null;
  if (loop !== null) {
    return <LoopRunMarker run={loop} createdAt={row.createdAt} />;
  }
  const resize = row.role === "user" ? sandboxResize(row.text) : null;
  if (resize !== null) {
    return <SandboxResizeNotice resize={resize} />;
  }
  const syncNote = row.role === "user" ? repoSyncNote(row.text) : null;
  if (syncNote !== null) {
    return <RepoSyncRow note={syncNote} createdAt={row.createdAt} />;
  }
  if (row.role === "user") {
    const originKind = isForkSeedAnchorRow(row) ? threadOriginKind : null;
    const canEditMessage =
      onEditMessage !== undefined &&
      row.initiator === "user" &&
      !row.turnRequest.isGrouped &&
      row.turnRequest.kind === "message" &&
      row.turnRequest.status === "accepted" &&
      (row.attachments?.imageUrls.length ?? 0) === 0;
    const onEdit = canEditMessage
      ? () => {
          const input: PromptInput[] = [];
          if (row.text.trim().length > 0) {
            input.push({
              type: "text",
              text: row.text,
              mentions: [...row.mentions],
            });
          }
          for (const path of row.attachments?.localImagePaths ?? []) {
            input.push({ type: "localImage", path });
          }
          for (const path of row.attachments?.localFilePaths ?? []) {
            input.push({ type: "localFile", path });
          }
          onEditMessage({
            messageId: row.id,
            expectedRequestSequence: row.sourceSeqStart,
            input,
          });
        }
      : undefined;
    return (
      <ConversationMessageContent
        attachments={row.attachments}
        createdAt={row.createdAt}
        originKind={originKind}
        initiator={row.initiator}
        mentions={row.mentions}
        mobileActionDisplay={mobileActionDisplay}
        onAddToChat={addMessageToChatHandler(
          onSelectionAddToChat,
          row.id,
          resolveMessageNumber,
        )}
        onEdit={onEdit}
        onOpenLink={onOpenLink}
        onOpenLocalFileLink={onOpenLocalFileLink}
        projectId={projectId}
        resolveMentionLink={resolveMentionLink}
        resolveUserAttachmentImageSrc={resolveUserAttachmentImageSrc}
        role="user"
        resolveSegmentLinkHref={resolveSegmentLinkHref}
        onTitleAction={onTitleAction}
        senderThreadId={row.senderThreadId}
        senderThreadProjectId={row.sender?.projectId}
        senderThreadTitle={row.sender?.title ?? null}
        senderIsPluginSideChat={row.sender?.isSideChat ?? false}
        senderPluginId={row.sender?.pluginId ?? null}
        systemMessageKind={row.systemMessageKind}
        systemMessageSubject={row.systemMessageSubject}
        pluginActions={rowPluginActions}
        text={row.text}
        threadId={row.threadId}
        turnRequest={row.turnRequest}
        workspaceRootPath={workspaceRootPath}
      />
    );
  }
  const onFork =
    onForkMessage === undefined
      ? undefined
      : () => onForkMessage({ sourceSeqEnd: row.sourceSeqEnd });
  const onSendToMain =
    onSendToMainMessage === undefined
      ? undefined
      : () => onSendToMainMessage({ messageText: row.text });
  const onSelectProse =
    reportProseSelection === undefined
      ? undefined
      : (selection: MessageProseSelection | null) =>
          reportProseSelection(
            row.id,
            selection === null
              ? null
              : { ...selection, sourceSeqEnd: row.sourceSeqEnd },
            messageReference,
          );
  return (
    <ConversationMessageContent
      attachments={row.attachments}
      createdAt={row.createdAt}
      id={row.id}
      onAddToChat={addMessageToChatHandler(
        onMessageAddToChat,
        row.id,
        resolveMessageNumber,
      )}
      onFork={onFork}
      onSendToMain={onSendToMain}
      forkDisabled={!canSpawnChild}
      onSelectProse={onSelectProse}
      onOpenLink={onOpenLink}
      onOpenLocalFileLink={onOpenLocalFileLink}
      onOpenPluginPanel={onOpenPluginPanel}
      pluginActions={rowPluginActions}
      projectId={projectId}
      resolveUserAttachmentImageSrc={resolveUserAttachmentImageSrc}
      role="assistant"
      showActions={showAssistantMessageActions}
      isFinalMessage={isFinalAssistantMessage}
      isLatestMessage={isLatestMessage}
      mobileActionDisplay={mobileActionDisplay}
      streaming={streaming}
      text={row.text}
      threadId={row.threadId}
      turnId={row.turnId}
      workspaceRootPath={workspaceRootPath}
    />
  );
});

function TimelineUnreadDivider({
  autoScroll,
  claimAutoScroll,
}: TimelineUnreadDividerProps) {
  const { threadId } = useTimelineRendererStaticContext();
  const bottomAnchor = useBottomAnchoredScroll();
  const dividerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!autoScroll || !bottomAnchor) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      const divider = dividerRef.current;
      if (!divider || !claimAutoScroll()) {
        return;
      }

      const scrollEl = bottomAnchor.getScrollElement();
      const fromTop = scrollEl ? Math.round(scrollEl.scrollTop) : -1;
      const maxBefore = scrollEl
        ? Math.round(Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight))
        : -1;
      bottomAnchor.scrollElementIntoViewClampedToMaxScroll({
        element: divider,
      });
      const toTop = scrollEl ? Math.round(scrollEl.scrollTop) : -1;
      recordThreadScrollEvent({
        threadId,
        detail: `unread_divider from=${fromTop} to=${toTop} max=${maxBefore}`,
      });
    }, 0);

    return () => window.clearTimeout(timeoutId);
  }, [autoScroll, bottomAnchor, claimAutoScroll, threadId]);

  return (
    <div
      ref={dividerRef}
      role="separator"
      aria-label="New messages"
      className={cn(
        "flex items-center gap-2 px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-timeline-accent",
      )}
      data-testid="thread-unread-divider"
    >
      <span className="shrink-0">New</span>
      <span className="h-px min-w-0 flex-1 bg-timeline-accent" aria-hidden />
    </div>
  );
}

function TimelineSystemDetailBlock({
  detail,
  streaming,
}: TimelineSystemDetailBlockProps) {
  return (
    <TimelineDetailScroll
      size="base"
      streaming={streaming}
      contentKey={detail}
      className="overflow-hidden rounded-lg border border-[color:color-mix(in_oklch,var(--ink)_11%,var(--canvas))] bg-card"
    >
      <pre className="whitespace-pre-wrap break-words px-4 py-3 font-mono text-xs leading-tight text-subtle-foreground opacity-70">
        {detail}
      </pre>
    </TimelineDetailScroll>
  );
}

function TimelineExpandableBody({
  activeLatestBundleId,
  compactActivityIntents,
  row,
  showAssistantMessageActions,
}: TimelineExpandableBodyProps) {
  const {
    onOpenLink,
    onOpenLocalFileLink,
    projectId,
    resolveUserAttachmentImageSrc,
    workspaceRootPath,
    resolveImageViewSrc,
  } = useTimelineRendererStaticContext();

  switch (row.kind) {
    case "bundle-summary":
    case "step-summary": {
      const list = (
        <TimelineRowsList
          rows={row.children}
          scopeActive={false}
          showAssistantMessageActions={showAssistantMessageActions}
          compactActivityIntents={true}
          spacing="bundle"
          unreadDividerAutoScroll={false}
          unreadDividerPlacement={null}
        />
      );
      if (!isNonExpandableSummary(row.children)) {
        return list;
      }
      const isFrontier =
        row.kind === "bundle-summary" && row.id === activeLatestBundleId;
      return (
        <TimelineDetailScroll
          size="summary"
          streaming={isFrontier}
          contentKey={timelineRowsSignature(row.children)}
        >
          {list}
        </TimelineDetailScroll>
      );
    }
    case "turn":
      return (
        <TurnRowBody
          row={row}
          compactActivityIntents={compactActivityIntents}
          showAssistantMessageActions={
            showAssistantMessageActions && row.status === "pending"
          }
        />
      );
    case "work":
      if (row.workKind === "delegation") {
        const delegationActive = row.status === "pending";
        return (
          <TimelineDetailScroll
            size="delegation"
            streaming={delegationActive}
            contentKey={`${timelineRowsSignature(row.childRows)}|${row.output.length}`}
            className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}
          >
            <div className="flex flex-col gap-3">
              {row.childRows.length > 0 ? (
                <TimelineRowsList
                  rows={row.childRows}
                  scopeActive={delegationActive}
                  showAssistantMessageActions={false}
                  compactActivityIntents={false}
                  spacing="nested"
                  unreadDividerAutoScroll={false}
                  unreadDividerPlacement={null}
                />
              ) : null}
              {row.output.trim().length > 0 ? (
                <ConversationMessageContent
                  attachments={null}
                  id={row.id}
                  onOpenLink={onOpenLink}
                  onOpenLocalFileLink={onOpenLocalFileLink}
                  projectId={projectId}
                  resolveUserAttachmentImageSrc={resolveUserAttachmentImageSrc}
                  role="assistant"
                  showActions={false}
                  mobileActionDisplay="overflow"
                  streaming={delegationActive}
                  text={row.output}
                  threadId={row.threadId}
                  turnId={row.turnId}
                  workspaceRootPath={workspaceRootPath}
                />
              ) : null}
            </div>
          </TimelineDetailScroll>
        );
      }
      return (
        <WorkRowBodyWithPluginRenderer
          row={row}
          resolveImageViewSrc={resolveImageViewSrc}
          workspaceRootPath={workspaceRootPath}
        />
      );
    case "system":
      if (row.systemKind === "operation" && row.operationKind === "reasoning") {
        return row.detail ? (
          <TimelineReasoningDetail text={row.detail} />
        ) : null;
      }
      return row.detail ? (
        <TimelineSystemDetailBlock
          detail={row.detail}
          streaming={row.status === "pending"}
        />
      ) : null;
    case "conversation":
      return null;
    default:
      return assertNever(row);
  }
}

function WorkRowBodyWithPluginRenderer({
  row,
  resolveImageViewSrc,
  workspaceRootPath,
}: {
  row: TimelineViewWorkRow;
  resolveImageViewSrc: ThreadTimelineImageViewSrcResolver | undefined;
  workspaceRootPath: string | undefined;
}) {
  const slot = usePluginTimelineRenderer(row);
  const original = useCallback(
    () => (
      <WorkRowBody
        row={row}
        resolveImageViewSrc={resolveImageViewSrc}
        workspaceRootPath={workspaceRootPath}
      />
    ),
    [resolveImageViewSrc, row, workspaceRootPath],
  );
  if (slot !== null && isPluginRenderableWorkRow(row)) {
    return (
      <PluginTimelineRendererBody row={row} slot={slot} original={original} />
    );
  }
  return original();
}

function TurnRowBody({
  compactActivityIntents,
  row,
  showAssistantMessageActions,
}: TurnRowBodyProps) {
  if (row.children === null) {
    return (
      <LazyTurnRowBody
        compactActivityIntents={compactActivityIntents}
        row={row}
        showAssistantMessageActions={showAssistantMessageActions}
      />
    );
  }

  return (
    <TimelineRowsList
      rows={row.children}
      scopeActive={false}
      showAssistantMessageActions={showAssistantMessageActions}
      compactActivityIntents={compactActivityIntents}
      spacing="nested"
      className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}
      unreadDividerAutoScroll={false}
      unreadDividerPlacement={null}
    />
  );
}

function LazyTurnRowBody({
  compactActivityIntents,
  row,
  showAssistantMessageActions,
}: TurnRowBodyProps) {
  const { getViewRows, threadId } = useTimelineRendererStaticContext();
  const { sourceSeqEnd, sourceSeqStart, threadId: rowThreadId, turnId } = row;
  const identity = useMemo<ThreadTimelineTurnSummaryDetailsQueryIdentity>(
    () => ({
      sourceSeqEnd,
      sourceSeqStart,
      threadId: threadId ?? rowThreadId,
      turnId,
    }),
    [sourceSeqEnd, sourceSeqStart, rowThreadId, turnId, threadId],
  );
  const {
    data: detail,
    isError,
    refetch,
  } = useThreadTimelineTurnSummaryDetails(identity);
  const handleRetry = useCallback((): void => {
    void refetch();
  }, [refetch]);
  const rows = detail ? getViewRows(detail.rows, { closedScope: true }) : null;

  if (!rows && isError) {
    return (
      <div className="flex items-center gap-2 text-sm text-destructive-text">
        <span>Failed to load turn details.</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleRetry}
          className="h-7 cursor-pointer border-destructive px-2 text-destructive hover:text-destructive"
        >
          <Icon name="RotateCcw" />
          Retry
        </Button>
      </div>
    );
  }
  if (rows) {
    return (
      <TimelineRowsList
        rows={rows}
        scopeActive={false}
        showAssistantMessageActions={showAssistantMessageActions}
        compactActivityIntents={compactActivityIntents}
        spacing="nested"
        className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}
        unreadDividerAutoScroll={false}
        unreadDividerPlacement={null}
      />
    );
  }
  return (
    <div className="text-sm text-muted-foreground">Loading turn details...</div>
  );
}

export const PAST_ROW_DIM_CLASS_NAME = "dark:opacity-40";

export function pastRowDimClassName({
  activeLatestBundleId,
  row,
  scopeActive,
}: ActiveSummaryTreatmentArgs): string | undefined {
  if (isActiveLatestBundleSummary({ activeLatestBundleId, row, scopeActive })) {
    return undefined;
  }
  switch (row.kind) {
    case "system":
      if (isWarningRow(row)) return undefined;
      return row.status === "completed" ? PAST_ROW_DIM_CLASS_NAME : undefined;
    case "work":
      return row.status === "completed" || row.status === "error"
        ? PAST_ROW_DIM_CLASS_NAME
        : undefined;
    case "turn":
    case "bundle-summary":
    case "step-summary":
      return row.status === "completed" ? PAST_ROW_DIM_CLASS_NAME : undefined;
    case "conversation":
      return undefined;
  }
}

function leadingIconForWorkRow(
  row: ThreadTimelineViewRow,
): IconName | undefined {
  if (row.kind !== "work") {
    return undefined;
  }
  return workRowGlyph(row, (glyph): glyph is string => glyph.length > 0);
}

export function systemOperationLeadingIcon(
  operationKind: TimelineSystemOperationKind,
  parentChangeAction: TimelineParentChange["action"] | null,
): IconName | undefined {
  switch (operationKind) {
    case "reasoning":
      return "AiBrain01";
    case "parent-change":
      return parentChangeAction === "release" ? "UserRound" : "UserRoundPlus";
    case "thread-provisioning":
      return "Terminal";
    case "thread-interrupted":
      return "AlertCircle";
    case "compaction":
      return "CircleArrowShrink";
    case "context-clear":
      return "Clean";
    case "generic":
    case "warning":
    case "deprecation":
    case "provider-unhandled":
      return undefined;
    default:
      return assertNever(operationKind);
  }
}

function leadingIconForSystemRow(
  row: ThreadTimelineViewRow,
): IconName | undefined {
  if (row.kind !== "system" || row.systemKind !== "operation") {
    return undefined;
  }
  return systemOperationLeadingIcon(
    row.operationKind,
    row.operationKind === "parent-change" ? row.parentChange.action : null,
  );
}

function leadingIconForRow(row: ThreadTimelineViewRow): IconName | undefined {
  return leadingIconForWorkRow(row) ?? leadingIconForSystemRow(row);
}

function leadingIconStyleForRow(
  row: ThreadTimelineViewRow,
): CSSProperties | undefined {
  if (row.kind !== "work") {
    return undefined;
  }
  return presentationTintStyle(workRowPresentation(row));
}

function leadingIconClassNameForRow(
  row: ThreadTimelineViewRow,
): string | undefined {
  if (
    row.kind === "work" &&
    row.status === "pending" &&
    isComputerUseRow(row)
  ) {
    return "bb-sidebar-computer-use-laptop";
  }
  return undefined;
}

function useLeadingIconUrlForRow(
  row: ThreadTimelineViewRow,
): string | undefined {
  return usePluginIconUrl(
    row.kind === "work" ? workRowPluginGlyph(row) : undefined,
  );
}

function TimelineRowView({
  activeComputerUseChapterId,
  activeLatestBundleId,
  compactActivityIntents,
  isFinalAssistantMessage,
  row,
  scopeActive,
  showAssistantMessageActions,
  spacing,
}: TimelineRowViewProps) {
  const horizontalPadding = timelineRowHorizontalPadding(spacing);
  const { onTitleAction, resolveSegmentLinkHref } =
    useTimelineRendererStaticContext();
  const commandWaiting = useContext(CommandWaitingContext);
  const titleState = getTimelineRowTitleRenderState({
    activeLatestBundleId,
    compactActivityIntents,
    row,
    scopeActive,
    waitsForComputer:
      commandWaiting && row.kind === "work" && row.status === "pending",
  });
  const pluginRendererSlot = usePluginTimelineRenderer(
    row.kind === "work" ? row : null,
  );
  const staticLeadingIconUrl = useLeadingIconUrlForRow(row);
  const latestPlanLimitRowId = useContext(LatestPlanLimitRowIdContext);
  const latestLocalModelErrorRowId = useContext(
    LatestLocalModelErrorRowIdContext,
  );
  const latestCloudLoginRowId = useContext(LatestCloudLoginRowIdContext);
  const latestAuthFailureRowId = useContext(LatestAuthFailureRowIdContext);
  const latestErrorRecoveryRowId = useContext(LatestErrorRecoveryRowIdContext);
  const waitingAgentSwitchRowId = useContext(WaitingAgentSwitchRowIdContext);
  // An older failed start stays out of sight while the thread runs or starts again; it comes back as history after.
  const threadRunning = useContext(ThreadRunningContext);
  const newerStart = useContext(NewerStartContext);
  const runningAgain = threadRunning || newerStart;
  if (runningAgain && failedStart(row)) return null;

  const agentSwitch = agentSwitchOf(row);
  if (agentSwitch) {
    return (
      <AgentSwitchRow
        threadId={row.threadId}
        agentSwitch={agentSwitch}
        waiting={row.id === waitingAgentSwitchRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind !== "parent-change" &&
    row.neverStopReturn
  ) {
    return (
      <NeverStopReturnRow
        toProvider={row.neverStopReturn.toProvider}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind !== "parent-change" &&
    row.creditRefund
  ) {
    return (
      <CreditRefundNotice
        refund={row.creditRefund}
        createdAt={row.createdAt}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }

  if (isOfflineRow(row)) {
    return (
      <OfflineRow
        row={row}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }

  const errorRow =
    row.kind === "system" && row.systemKind === "error" ? row : null;
  const planLimitSwitch = errorRow?.planLimitSwitch;
  const creditsTitle = errorRow?.usageCreditsRequired ? errorRow.title : undefined;
  if (
    row.kind === "system" &&
    row.systemKind === "error" &&
    row.planLimitAccountSwitch
  ) {
    return (
      <PlanLimitAccountSwitchedRow
        creditsTitle={creditsTitle}
        switched={row.planLimitAccountSwitch}
        detail={row.detail ?? row.title}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (
    spacing === "top-level" &&
    row.kind === "work" &&
    row.workKind === "workflow" &&
    isBackgroundCommandTaskType(row.taskType)
  ) {
    return <BackgroundCommandBubble row={row} />;
  }
  if (errorRow?.outage) {
    return (
      <OutageRow
        threadId={row.threadId}
        title={errorRow.title}
        detail={errorRow.detail}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  const localModelRow =
    errorRow ?? (failedStart(row) && row.kind === "system" ? row : null);
  if (localModelRow && isLocalModelLoadErrorRow(localModelRow)) {
    return (
      <LocalModelErrorRow
        threadId={row.threadId}
        title={localModelRow.title}
        detail={localModelRow.detail}
        errorProvider={errorRow?.errorProvider}
        latest={row.id === latestLocalModelErrorRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  const cloudLogin = cloudLoginRowProvider(row);
  if (cloudLogin) {
    return (
      <CloudLoginRow
        row={row}
        provider={cloudLogin}
        latest={row.id === latestCloudLoginRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (row.id === latestPlanLimitRowId) {
    return (
      <PlanLimitRow
        creditsTitle={creditsTitle}
        rowId={row.id}
        rowAt={row.createdAt}
        threadId={row.threadId}
        limitProvider={errorRow?.planLimitProvider}
        switched={planLimitSwitch}
        refusal={errorRow?.refusal}
        refusalModel={errorRow?.refusalModel}
        title={errorRow?.title}
        detail={errorRow?.detail ?? (errorRow?.refusal ? null : errorRow?.title)}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (planLimitSwitch) {
    return (
      <PlanLimitSwitchedRow
        creditsTitle={creditsTitle}
        switched={planLimitSwitch}
        refusal={errorRow?.refusal}
        refusalModel={errorRow?.refusalModel}
        detail={errorRow?.detail ?? errorRow?.title}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (errorRow?.planLimit || errorRow?.refusal || errorRow?.usageCreditsRequired) {
    return (
      <PlanLimitPastRow
        creditsTitle={creditsTitle}
        provider={errorRow.planLimitProvider}
        rowAt={row.createdAt}
        refusal={errorRow.refusal}
        refusalModel={errorRow.refusalModel}
        title={errorRow.title}
        detail={errorRow.detail ?? (errorRow.refusal ? null : errorRow.title)}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (isGoogleVerifyRow(row)) {
    return (
      <GoogleVerifyRow
        row={row}
        latest={row.id === latestAuthFailureRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  const hermesLogin = hermesLoginRow(row);
  if (hermesLogin) {
    return (
      <HermesLoginRow
        row={row}
        reason={hermesLogin}
        latest={row.id === latestAuthFailureRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  if (isAuthFailureRow(row)) {
    return (
      <AuthFailureRow
        row={row}
        latest={row.id === latestAuthFailureRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }
  const errorRecovery = matchErrorRecovery(row);
  if (errorRecovery) {
    return (
      <ErrorRecoveryRow
        row={row}
        match={errorRecovery}
        latest={row.id === latestErrorRecoveryRowId}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }

  if (row.kind === "conversation") {
    return (
      <ConversationRow
        isFinalAssistantMessage={isFinalAssistantMessage}
        row={row}
        showAssistantMessageActions={showAssistantMessageActions}
      />
    );
  }

  if (row.kind === "bundle-summary" || row.kind === "step-summary") {
    const isActiveChapter =
      scopeActive &&
      (row.status === "pending" ||
        row.id === activeComputerUseChapterId ||
        isActiveLatestBundleSummary({
          activeLatestBundleId,
          row,
          scopeActive,
        }));
    if (analyzeComputerUseChapter(row, { active: isActiveChapter }) !== null) {
      return (
        <ComputerUseChapterTimelineRowView
          row={row}
          active={isActiveChapter}
          horizontalPadding={horizontalPadding}
        />
      );
    }
  }

  if (titleState.kind === "compact-activity-intents") {
    return (
      <>
        {titleState.titles.map((entry) => (
          <TimelineStaticRowHeader
            key={entry.id}
            horizontalPadding={horizontalPadding}
            className={pastRowDimClassName({
              activeLatestBundleId,
              row,
              scopeActive,
            })}
          >
            <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
              <Icon
                name={activityIntentTitleGlyph(entry)}
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <TimelineTitleView
                title={entry.title}
                onTitleAction={onTitleAction}
                resolveSegmentLinkHref={resolveSegmentLinkHref}
              />
            </span>
          </TimelineStaticRowHeader>
        ))}
      </>
    );
  }

  const errorText =
    row.kind === "system" && row.systemKind === "error"
      ? (row.detail ?? row.title)
      : null;
  const cliProblem = providerCliProblem(errorText);
  if (cliProblem) {
    return (
      <ProviderCliProblemRow
        threadId={row.threadId}
        problem={cliProblem}
        detail={errorText}
        className={timelineRowHorizontalPaddingClassName(horizontalPadding)}
      />
    );
  }

  if (!isRowExpandable(row) && pluginRendererSlot === null) {
    const staticLeadingIcon = leadingIconForRow(row);
    const staticLeadingIconStyle = leadingIconStyleForRow(row);
    const staticLeadingIconClassName = leadingIconClassNameForRow(row);
    return (
      <TimelineStaticRowHeader
        horizontalPadding={horizontalPadding}
        className={pastRowDimClassName({
          activeLatestBundleId,
          row,
          scopeActive,
        })}
      >
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <TimelineLeadingIcon
            icon={staticLeadingIcon}
            iconUrl={staticLeadingIconUrl}
            style={staticLeadingIconStyle}
            className={staticLeadingIconClassName}
          />
          <TimelineTitleView
            title={titleState.title}
            onTitleAction={onTitleAction}
            resolveSegmentLinkHref={resolveSegmentLinkHref}
          />
        </span>
      </TimelineStaticRowHeader>
    );
  }

  return (
    <MemoizedTimelineExpandableRowView
      activeLatestBundleId={activeLatestBundleId}
      row={row}
      scopeActive={scopeActive}
      showAssistantMessageActions={showAssistantMessageActions}
      title={titleState.title}
      horizontalPadding={horizontalPadding}
      compactActivityIntents={compactActivityIntents}
    />
  );
}

const MemoizedTimelineRowView = memo(
  TimelineRowView,
  areTimelineRowViewPropsEqual,
);

function ComputerUseChapterTimelineRowView({
  row,
  active,
  horizontalPadding,
}: {
  row: TimelineWorkSummaryRow;
  active: boolean;
  horizontalPadding: TimelineRowHorizontalPadding;
}) {
  const {
    onTitleAction,
    resolveImageViewSrc,
    resolveSegmentLinkHref,
    workspaceRootPath,
  } = useTimelineRendererStaticContext();
  const { initialAutoExpandedRowIds, liveAutoExpandedRowIds } =
    useTimelineTurnStateContext();
  const searchExpandedRowIds = useContext(TimelineSearchExpansionContext);
  const renderWorkRowBody = useCallback(
    (workRow: TimelineViewWorkRow) => (
      <WorkRowBodyWithPluginRenderer
        row={workRow}
        resolveImageViewSrc={resolveImageViewSrc}
        workspaceRootPath={workspaceRootPath}
      />
    ),
    [resolveImageViewSrc, workspaceRootPath],
  );

  return (
    <ComputerUseChapterRow
      row={row}
      active={active}
      horizontalPadding={horizontalPadding}
      autoExpanded={
        liveAutoExpandedRowIds.has(row.id) ||
        initialAutoExpandedRowIds.has(row.id)
      }
      forceExpanded={searchExpandedRowIds.has(row.id)}
      resolveImageViewSrc={resolveImageViewSrc}
      workspaceRootPath={workspaceRootPath}
      renderWorkRowBody={renderWorkRowBody}
      onTitleAction={onTitleAction}
      resolveSegmentLinkHref={resolveSegmentLinkHref}
    />
  );
}

/** The memory chip already says what went wrong, so the killed command shows only how long it ran. */
function withoutErrorWord(
  title: TimelineTitle,
  row: ThreadTimelineViewRow,
): TimelineTitle {
  if (row.kind !== "work" || row.workKind !== "command") return title;
  const { startedAt, completedAt } = row;
  return {
    ...title,
    decorations: title.decorations.map((part) =>
      part.kind === "status"
        ? { kind: "duration", startedAt, completedAt, em: false }
        : part,
    ),
  };
}

function TimelineExpandableRowView({
  activeLatestBundleId,
  compactActivityIntents,
  scopeActive,
  showAssistantMessageActions,
  title,
  horizontalPadding,
  row,
}: TimelineExpandableRowViewProps) {
  const { onTitleAction, resolveSegmentLinkHref } =
    useTimelineRendererStaticContext();
  const {
    initialAutoExpandedRowIds,
    liveAutoExpandedRowIds,
    terminalAutoExpandedRowIds,
  } = useTimelineTurnStateContext();
  const searchExpandedRowIds = useContext(TimelineSearchExpansionContext);
  const renderBody = useCallback(
    () => (
      <TimelineExpandableBody
        activeLatestBundleId={activeLatestBundleId}
        row={row}
        compactActivityIntents={compactActivityIntents}
        showAssistantMessageActions={showAssistantMessageActions}
      />
    ),
    [
      activeLatestBundleId,
      compactActivityIntents,
      row,
      showAssistantMessageActions,
    ],
  );

  const leadingIcon = leadingIconForRow(row);
  const leadingIconUrl = useLeadingIconUrlForRow(row);
  const leadingIconStyle = leadingIconStyleForRow(row);
  const leadingIconClassName = leadingIconClassNameForRow(row);
  const memoryOffer = useMemoryOffer(row.id);
  const chip = memoryOffer ? (
    <MemoryOffer
      threadId={row.threadId}
      offer={memoryOffer}
      className="ml-0.5"
    />
  ) : row.kind === "work" &&
    row.workKind === "command" &&
    row.status === "pending" &&
    row.approvalStatus !== "waiting_for_approval" ? (
    <GpuOffer
      threadId={row.threadId}
      itemId={row.callId}
      startedAt={row.startedAt}
      className="ml-0.5"
      otherwise={
        <CpuOffer
          threadId={row.threadId}
          itemId={row.callId}
          startedAt={row.startedAt}
          className="ml-0.5"
        />
      }
    />
  ) : null;

  return (
    <ExpandableTimelineRow
      reasoningExpansionKey={
        row.kind === "system" &&
        row.systemKind === "operation" &&
        row.operationKind === "reasoning"
          ? (row.reasoningId ?? row.id)
          : undefined
      }
      title={title}
      titleContent={
        chip ? (
          <>
            <TimelineTitleView
              title={memoryOffer ? withoutErrorWord(title, row) : title}
              onTitleAction={onTitleAction}
              resolveSegmentLinkHref={resolveSegmentLinkHref}
            />
            {chip}
          </>
        ) : undefined
      }
      summaryClassName={
        memoryOffer
          ? undefined
          : pastRowDimClassName({ activeLatestBundleId, row, scopeActive })
      }
      horizontalPadding={horizontalPadding}
      leadingIcon={leadingIcon}
      leadingIconFallback={
        row.kind === "work"
          ? workRowGlyph(row, (glyph): glyph is never => false)
          : undefined
      }
      leadingIconUrl={leadingIconUrl}
      leadingIconStyle={leadingIconStyle}
      leadingIconClassName={leadingIconClassName}
      autoExpanded={
        liveAutoExpandedRowIds.has(row.id) ||
        initialAutoExpandedRowIds.has(row.id) ||
        (row.kind === "work" && row.workKind === "image-generation")
      }
      forceExpanded={searchExpandedRowIds.has(row.id)}
      terminalAutoExpanded={terminalAutoExpandedRowIds.has(row.id)}
      onTitleAction={onTitleAction}
      resolveSegmentLinkHref={resolveSegmentLinkHref}
      renderBody={renderBody}
    />
  );
}

const MemoizedTimelineExpandableRowView = memo(
  TimelineExpandableRowView,
  areTimelineExpandableRowViewPropsEqual,
);

function findUnreadDividerIndex({
  rows,
  unreadDividerPlacement,
}: FindUnreadDividerIndexArgs): number {
  if (unreadDividerPlacement === null) {
    return -1;
  }

  switch (unreadDividerPlacement.kind) {
    case "before-first":
      return rows.length > 0 ? 0 : -1;
    case "after-cutoff":
      return rows.findIndex((row) =>
        isUnreadDividerCandidateAfterCutoff({
          cutoffAt: unreadDividerPlacement.cutoffAt,
          row,
        }),
      );
    default:
      assertNever(unreadDividerPlacement);
  }
}

function isUserAuthoredConversationRow(row: ThreadTimelineViewRow): boolean {
  return (
    row.kind === "conversation" &&
    row.role === "user" &&
    row.initiator === "user"
  );
}

function isUnreadDividerCandidateAfterCutoff({
  cutoffAt,
  row,
}: IsUnreadDividerCandidateAfterCutoffArgs): boolean {
  if (row.createdAt <= cutoffAt) {
    return false;
  }

  return !isUserAuthoredConversationRow(row);
}

function isWarningRow(row: ThreadTimelineViewRow): boolean {
  return (
    row.kind === "system" &&
    row.systemKind === "operation" &&
    (row.operationKind === "warning" || row.operationKind === "deprecation")
  );
}

function isAssistantReplyRow(row: ThreadTimelineViewRow): boolean {
  return row.kind === "conversation" && row.role === "assistant";
}

function isAgentActivityRow(row: ThreadTimelineViewRow): boolean {
  if (
    row.kind === "work" ||
    row.kind === "turn" ||
    row.kind === "bundle-summary" ||
    row.kind === "step-summary"
  ) {
    return true;
  }
  return (
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind === "reasoning"
  );
}

/** Top-level assistant messages that end a response block (not followed by more tools, reasoning, or replies before the next prompt). */
function collectFinalAssistantMessageIds(
  rows: readonly ThreadTimelineViewRow[],
): ReadonlySet<string> {
  const finalIds = new Set<string>();
  let candidateId: string | null = null;

  for (const row of rows) {
    if (row.kind === "conversation" && row.role === "user") {
      if (candidateId !== null) {
        finalIds.add(candidateId);
        candidateId = null;
      }
      continue;
    }
    if (row.kind === "conversation" && row.role === "assistant") {
      candidateId = row.id;
      continue;
    }
    if (isAgentActivityRow(row)) {
      candidateId = null;
    }
  }

  if (candidateId !== null) {
    finalIds.add(candidateId);
  }
  return finalIds;
}

function buildTimelineRowsListItems({
  rows,
  scopeActive,
  unreadDividerPlacement,
}: BuildTimelineRowsListItemsArgs): TimelineRowsListItem[] {
  const items: TimelineRowsListItem[] = [];
  const dividerIndex = findUnreadDividerIndex({
    rows,
    unreadDividerPlacement,
  });

  for (let index = 0; index < rows.length; index++) {
    if (index === dividerIndex) {
      items.push({ kind: "unread-divider", id: "thread-unread-divider" });
    }
    const row = rows[index]!;
    if (!isWarningRow(row)) {
      items.push({ kind: "row", row });
      continue;
    }
    let end = index + 1;
    while (
      end < rows.length &&
      end !== dividerIndex &&
      isWarningRow(rows[end]!)
    ) {
      end++;
    }
    const run = rows.slice(index, end);
    if (!scopeActive || rows.slice(end).some(isAssistantReplyRow)) {
      items.push({
        kind: "warning-group",
        id: `warnings:${row.id}`,
        rows: run,
      });
    } else {
      items.push(
        ...run.map((runRow) => ({ kind: "row" as const, row: runRow })),
      );
    }
    index = end - 1;
  }

  return items;
}

function timelineRowsListItemKey(item: TimelineRowsListItem): string {
  switch (item.kind) {
    case "row":
      return item.row.id;
    case "unread-divider":
      return `divider:${item.id}`;
    case "warning-group":
      return item.id;
  }
}

function TimelineWarningGroup({
  rowProps,
  rows,
}: {
  rowProps: Omit<TimelineRowViewProps, "row">;
  rows: readonly ThreadTimelineViewRow[];
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <div
        className={timelineRowHorizontalPaddingClassName(
          timelineRowHorizontalPadding(rowProps.spacing),
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-sm leading-5 text-muted-foreground transition-colors hover:text-foreground"
        >
          <Icon name="AlertTriangle" className="size-3.5" />
          {rows.length === 1 ? "1 warning" : `${rows.length} warnings`}
          <Icon
            name="ChevronRight"
            className={cn(
              "size-3 transition-transform",
              expanded && "rotate-90",
            )}
          />
        </button>
      </div>
      {expanded
        ? rows.map((row) => (
            <MemoizedTimelineRowView key={row.id} {...rowProps} row={row} />
          ))
        : null}
    </div>
  );
}

function TimelineRowItemWrapper({
  children,
  row,
  spacing,
  windowedState,
}: {
  children: ReactNode;
  row: ThreadTimelineViewRow;
  spacing: TimelineRowsListSpacing;
  windowedState: TimelineWindowedItemRenderState;
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const composedRef = useComposedRefs(wrapperRef, windowedState.itemRef);
  const isTopLevel = spacing === "top-level";
  useArmTopLevelTimelineRowContainment(
    wrapperRef,
    isTopLevel && !windowedState.windowingEnabled,
  );
  return (
    <div
      ref={composedRef}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={
        row.kind === "conversation"
          ? row.role
          : row.kind === "work"
            ? row.workKind
            : row.kind
      }
      data-timeline-row-seq={row.sourceSeqStart}
      data-timeline-window-key={row.id}
      data-index={windowedState.itemIndex}
      className={
        isTopLevel && !windowedState.windowingEnabled
          ? TOP_LEVEL_TIMELINE_ROW_INTRINSIC_SIZE_CLASS_NAME
          : undefined
      }
      style={
        windowedState.itemStyle ??
        (isTopLevel && !windowedState.windowingEnabled
          ? timelineRowContainmentStyle(row)
          : undefined)
      }
    >
      {children}
    </div>
  );
}

const MAX_MEASUREMENT_THREADS = 32;
const timelineMeasurementsByThread = new Map<string, Map<string, number>>();

function getThreadWindowingMeasurements(
  threadId: string | undefined,
): Map<string, number> {
  if (!threadId) return new Map();
  const existing = timelineMeasurementsByThread.get(threadId);
  if (existing !== undefined) {
    timelineMeasurementsByThread.delete(threadId);
    timelineMeasurementsByThread.set(threadId, existing);
    return existing;
  }
  const next = new Map<string, number>();
  timelineMeasurementsByThread.set(threadId, next);
  if (timelineMeasurementsByThread.size > MAX_MEASUREMENT_THREADS) {
    const oldest = timelineMeasurementsByThread.keys().next().value;
    if (oldest !== undefined) timelineMeasurementsByThread.delete(oldest);
  }
  return next;
}

const TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT = 10;

function estimateTimelineWindowedRowHeight(
  row: ThreadTimelineViewRow,
  spacing: TimelineRowsListSpacing,
): number {
  if (row.kind !== "conversation") {
    if (
      row.kind === "work" &&
      (row.workKind === "image-view" || row.workKind === "image-generation")
    ) {
      return 260;
    }
    return spacing === "top-level" ? 28 : spacing === "bundle" ? 24 : 28;
  }
  if (
    row.role === "user" &&
    row.sender?.pluginId == null &&
    (row.initiator === "system" ||
      (row.initiator === "agent" && row.senderThreadId !== null))
  ) {
    return 56;
  }
  const charsPerLine =
    spacing === "top-level" ? (row.role === "user" ? 76 : 95) : 64;
  let lineCount = 0;
  for (const line of row.text.split("\n")) {
    lineCount += Math.max(1, Math.ceil(line.length / charsPerLine));
  }
  if (row.role === "user") {
    lineCount = Math.min(lineCount, 22);
    const attachmentHeight =
      row.attachments &&
      (row.attachments.imageUrls.length > 0 ||
        row.attachments.localImagePaths.length > 0)
        ? 88
        : 0;
    return 50 + lineCount * 23 + attachmentHeight;
  }
  const imageMatches = row.text.match(/!\[/g);
  const imageHeight = imageMatches ? imageMatches.length * 240 : 0;
  return 20 + lineCount * 23 + imageHeight;
}

function TimelineRowsList({
  compactActivityIntents,
  hasOlderTimelineRows,
  isLoadingOlderTimelineRows,
  navigationTargetRowId,
  onLoadOlderRows,
  rows,
  scopeActive,
  showAssistantMessageActions,
  spacing,
  className,
  unreadDividerAutoScroll,
  unreadDividerPlacement,
}: TimelineRowsListProps) {
  const { threadId } = useTimelineRendererStaticContext();
  const bottomAnchor = useBottomAnchoredScroll();
  const scrollRestoreRowId = useContext(TimelineScrollRestoreRowIdContext);
  const detailScrollRoot = useContext(TimelineWindowingScrollRootContext);
  const timelineWindowingEnabled = useContext(TimelineWindowingEnabledContext);
  const inheritedMeasurements = useContext(
    TimelineWindowingMeasurementsContext,
  );
  const [standaloneMeasurements] = useState(() => new Map<string, number>());
  const measurements = inheritedMeasurements ?? standaloneMeasurements;
  const scrolledUnreadDividerKeyRef = useRef<string | null>(null);
  const unreadDividerKey =
    unreadDividerPlacement === null
      ? null
      : `${threadId ?? ""}:${unreadDividerPlacement.kind === "before-first" ? "before-first" : unreadDividerPlacement.cutoffAt}`;
  const claimUnreadDividerAutoScroll = useCallback(() => {
    if (
      unreadDividerKey === null ||
      scrolledUnreadDividerKeyRef.current === unreadDividerKey
    ) {
      return false;
    }
    scrolledUnreadDividerKeyRef.current = unreadDividerKey;
    return true;
  }, [unreadDividerKey]);
  const searchExpandedRowIds = useTimelineSearchExpansionRowIds(rows);
  const stableSearchExpandedRowIds = useStableReadonlySet(searchExpandedRowIds);
  useScrollToSearchedMessage(rows, threadId, {
    hasOlderRows: hasOlderTimelineRows,
    isLoadingOlderRows: isLoadingOlderTimelineRows,
    onLoadOlderRows,
  });
  const activeLatestBundleId = useMemo(
    () => findActiveLatestBundleId(rows),
    [rows],
  );
  const activeComputerUseChapterId = useMemo(
    () => findActiveComputerUseChapterId(rows),
    [rows],
  );
  const finalAssistantMessageIds = useMemo(
    () =>
      spacing === "top-level"
        ? collectFinalAssistantMessageIds(rows)
        : EMPTY_ROW_ID_SET,
    [rows, spacing],
  );
  const items = useMemo(
    () =>
      buildTimelineRowsListItems({ rows, scopeActive, unreadDividerPlacement }),
    [rows, scopeActive, unreadDividerPlacement],
  );
  const itemKeys = useMemo(() => items.map(timelineRowsListItemKey), [items]);
  const alwaysMountedKeys = useMemo(() => {
    const keys = new Set<string>();
    const lastItem = items.at(-1);
    if (lastItem !== undefined) {
      keys.add(timelineRowsListItemKey(lastItem));
    }
    if (activeComputerUseChapterId !== null) {
      keys.add(activeComputerUseChapterId);
    }
    for (const item of items) {
      if (item.kind === "unread-divider") {
        keys.add(`divider:${item.id}`);
      }
    }
    for (const rowId of stableSearchExpandedRowIds) {
      keys.add(rowId);
    }
    if (spacing === "top-level" && scrollRestoreRowId !== null) {
      keys.add(scrollRestoreRowId);
    }
    if (
      spacing === "top-level" &&
      timelineWindowingEnabled &&
      navigationTargetRowId != null
    ) {
      keys.add(navigationTargetRowId);
    }
    return keys;
  }, [
    activeComputerUseChapterId,
    items,
    scrollRestoreRowId,
    spacing,
    stableSearchExpandedRowIds,
    navigationTargetRowId,
    timelineWindowingEnabled,
  ]);
  const getWindowingScrollElement =
    detailScrollRoot?.getScrollElement ??
    bottomAnchor?.getScrollElement ??
    null;
  const isTopLevelList = spacing === "top-level";
  const { measureRef: messageColumnWidthSourceRef, width: messageColumnWidth } =
    useMeasuredWidth({ enabled: isTopLevelList });
  const messageColumnWidthValue = useMemo(
    () => ({ width: messageColumnWidth }),
    [messageColumnWidth],
  );
  return (
    <TimelineSearchExpansionContext.Provider value={stableSearchExpandedRowIds}>
      <MessageColumnWidthContext.Provider
        value={isTopLevelList ? messageColumnWidthValue : null}
      >
        <div
          ref={isTopLevelList ? messageColumnWidthSourceRef : undefined}
          className={cn(
            "flex min-w-0 flex-col [&_button:not(:disabled)]:cursor-pointer",
            timelineRowsListGapClassName(spacing),
            className,
          )}
          data-timeline-row-list={spacing}
        >
          <TimelineWindowedItemsLoader
            enabled={timelineWindowingEnabled}
            alwaysMountedKeys={alwaysMountedKeys}
            estimateItemHeight={(index) => {
              const item = items[index];
              return item?.kind === "row"
                ? estimateTimelineWindowedRowHeight(item.row, spacing)
                : 28;
            }}
            gap={spacing === "bundle" ? 0 : 8}
            getScrollElement={getWindowingScrollElement}
            itemKeys={itemKeys}
            measurements={measurements}
            minItemCount={
              spacing === "top-level" ? TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT : 20
            }
            scrollLogThreadId={spacing === "top-level" ? threadId : undefined}
            renderItem={(index, windowedState) => {
              const item = items[index];
              if (item === undefined) {
                return null;
              }
              if (item.kind === "unread-divider") {
                return (
                  <div
                    key={item.id}
                    ref={windowedState.itemRef}
                    data-index={windowedState.itemIndex}
                    data-timeline-window-key={`divider:${item.id}`}
                    style={windowedState.itemStyle}
                  >
                    <TimelineUnreadDivider
                      autoScroll={unreadDividerAutoScroll}
                      claimAutoScroll={claimUnreadDividerAutoScroll}
                    />
                  </div>
                );
              }
              if (item.kind === "warning-group") {
                return (
                  <TimelineRowItemWrapper
                    key={item.id}
                    row={item.rows[0]!}
                    spacing={spacing}
                    windowedState={windowedState}
                  >
                    <TimelineWarningGroup
                      rows={item.rows}
                      rowProps={{
                        activeComputerUseChapterId,
                        activeLatestBundleId,
                        compactActivityIntents,
                        scopeActive,
                        showAssistantMessageActions,
                        spacing,
                      }}
                    />
                  </TimelineRowItemWrapper>
                );
              }
              return (
                <TimelineRowItemWrapper
                  key={item.row.id}
                  row={item.row}
                  spacing={spacing}
                  windowedState={windowedState}
                >
                  <MemoizedTimelineRowView
                    activeComputerUseChapterId={activeComputerUseChapterId}
                    activeLatestBundleId={activeLatestBundleId}
                    isFinalAssistantMessage={finalAssistantMessageIds.has(
                      item.row.id,
                    )}
                    row={item.row}
                    scopeActive={scopeActive}
                    showAssistantMessageActions={showAssistantMessageActions}
                    spacing={spacing}
                    compactActivityIntents={compactActivityIntents}
                  />
                </TimelineRowItemWrapper>
              );
            }}
          />
        </div>
      </MessageColumnWidthContext.Provider>
    </TimelineSearchExpansionContext.Provider>
  );
}

function ThreadTimelineRowsComponent(props: ThreadTimelineRowsProps) {
  const ownerKey = props.threadId ?? props.timelineRows[0]?.threadId ?? "";
  return (
    <TimelineImageGallery key={ownerKey}>
      <ThreadTimelineRowsForTimelineView {...props} />
    </TimelineImageGallery>
  );
}

function ThreadTimelineRowsForTimelineView(props: ThreadTimelineRowsProps) {
  useSlowRenderSpan("timeline_rows");
  const getViewRows = useTimelineViewRowsCache(props.threadId);
  const [windowingMeasurements] = useState(() =>
    getThreadWindowingMeasurements(props.threadId),
  );
  const rows = useMemo(
    () => getViewRows(props.timelineRows),
    [getViewRows, props.timelineRows],
  );
  const resolveMessageNumber = useMessageNumberResolver({
    hasOlderTimelineRows: props.hasOlderTimelineRows ?? false,
    threadId: props.threadId,
    timelineRows: props.timelineRows,
  });
  const heightSnapRevision = timelineHeightSnapRevision(props.timelineRows);
  const latestActionableAssistantMessageId = useMemo(
    () => findLastActionableAssistantMessageId(rows),
    [rows],
  );
  const latestConversationRowId = useMemo(
    () => findLastConversationRowId(rows),
    [rows],
  );
  const cloud = useIsCloudThread(props.threadId);
  const commandWaiting = useCommandWaiting(props.threadId);
  const pages = useMemo(() => findPages(rows, cloud), [rows, cloud]);
  const latestActionableUserMessageId = useMemo(
    () =>
      findLastActionableUserMessageId(
        rows,
        props.onSelectionAddToChat !== undefined ||
          props.onEditMessage !== undefined,
      ),
    [props.onEditMessage, props.onSelectionAddToChat, rows],
  );
  const scopeActive = isRunningThreadRuntimeDisplayStatus(
    props.threadRuntimeDisplayStatus,
  );
  const waitingAgentSwitchRowId = useMemo(
    () => findWaitingAgentSwitchRowId(rows),
    [rows],
  );
  // A model picked mid-turn waits below the turn that still runs.
  const workRows = useMemo(
    () =>
      waitingAgentSwitchRowId === null
        ? rows
        : rows.filter((row) => row.id !== waitingAgentSwitchRowId),
    [rows, waitingAgentSwitchRowId],
  );
  const streamingAssistantMessageId = useMemo(
    () => (scopeActive ? findStreamingAssistantMessageId(workRows) : null),
    [workRows, scopeActive],
  );
  const latestPlanLimitRowId = useMemo(
    () => findLatestPlanLimitRowId(rows, scopeActive),
    [rows, scopeActive],
  );
  const latestLocalModelErrorRowId = useMemo(
    () => findLatestLocalModelErrorRowId(rows, scopeActive),
    [rows, scopeActive],
  );
  const latestCloudLoginRowId = useMemo(
    () => findLatestCloudLoginRowId(rows) ?? null,
    [rows],
  );
  const newerStart = useMemo(() => hasNewerStart(rows) === true, [rows]);
  const latestAuthFailureRowId = useMemo(
    () => findLatestAuthFailureRowId(rows, scopeActive),
    [rows, scopeActive],
  );
  const latestErrorRecoveryRowId = useMemo(
    () => findLatestErrorRecoveryRowId(rows, scopeActive),
    [rows, scopeActive],
  );
  const computedAutoExpansionRowIds = useMemo(
    () => collectTimelineAutoExpansionRowIds({ rows: workRows, scopeActive }),
    [workRows, scopeActive],
  );
  const liveAutoExpandedRowIds = useStableReadonlySet(
    computedAutoExpansionRowIds.liveExpandedRowIds,
  );
  const [terminalExpansionState, setTerminalExpansionState] = useState(() => ({
    frontier: computedAutoExpansionRowIds.terminalFrontierRowIds,
    accumulated: mergeTerminalExpansionIds(
      EMPTY_ROW_ID_SET,
      computedAutoExpansionRowIds.terminalFrontierRowIds,
    ),
  }));
  let accumulatedTerminalRowIds = terminalExpansionState.accumulated;
  if (
    computedAutoExpansionRowIds.terminalFrontierRowIds.size > 0 &&
    terminalExpansionState.frontier !==
      computedAutoExpansionRowIds.terminalFrontierRowIds
  ) {
    accumulatedTerminalRowIds = mergeTerminalExpansionIds(
      terminalExpansionState.accumulated,
      computedAutoExpansionRowIds.terminalFrontierRowIds,
    );
    setTerminalExpansionState({
      frontier: computedAutoExpansionRowIds.terminalFrontierRowIds,
      accumulated: accumulatedTerminalRowIds,
    });
  }
  const terminalAutoExpandedRowIds = useStableReadonlySet(
    accumulatedTerminalRowIds,
  );
  const initialAutoExpandedRowIds = useStableReadonlySet(
    props.initialExpanded ?? EMPTY_ROW_ID_SET,
  );
  const projectId = props.projectId;
  const messageDirectiveSlots = useSyncExternalStore(
    subscribePluginSlots,
    () => getPluginSlotSnapshot().messageDirectives,
    () => EMPTY_PLUGIN_SLOT_SNAPSHOT.messageDirectives,
  );
  const allMessageActionSlots = useSyncExternalStore(
    subscribePluginSlots,
    () => getPluginSlotSnapshot().messageActions,
    () => EMPTY_PLUGIN_SLOT_SNAPSHOT.messageActions,
  );
  // Fork-only actions (side chat) show exactly where the Fork button does.
  const canFork = props.onForkMessage !== undefined;
  const messageActionSlots = useMemo(
    () =>
      canFork
        ? allMessageActionSlots
        : allMessageActionSlots.filter((slot) => !slot.experimental_requiresFork),
    [allMessageActionSlots, canFork],
  );
  const messageDirectiveRegistry = useMemo(
    () => buildMessageDirectiveRegistry(messageDirectiveSlots),
    [messageDirectiveSlots],
  );
  const resolveSegmentLinkHref = useMemo<TimelineTitleLinkResolver>(() => {
    return (link) => {
      return projectId !== undefined
        ? getThreadRoutePath({ projectId, threadId: link.threadId })
        : null;
    };
  }, [projectId]);
  const onSelectionAddToChat = props.onSelectionAddToChat;
  const timelineThreadId = props.threadId;
  const hasPluginSelectionActions =
    timelineThreadId !== undefined && messageActionSlots.length > 0;
  const onSelectionForkMessage = props.canSpawnChild
    ? props.onForkMessage
    : undefined;
  const hasSelectionActions =
    onSelectionAddToChat !== undefined ||
    hasPluginSelectionActions ||
    onSelectionForkMessage !== undefined;
  const [activeSelection, setActiveSelection] = useState<{
    rowId: string;
    selection: MessageProseSelection;
    message: ThreadChatMessageReference;
  } | null>(null);
  const reportProseSelection = useMemo<
    | ((
        rowId: string,
        selection: MessageProseSelection | null,
        message: ThreadChatMessageReference,
      ) => void)
    | undefined
  >(
    () =>
      hasSelectionActions
        ? (rowId, selection, message) => {
            setActiveSelection((current) => {
              if (selection !== null) {
                return { rowId, selection, message };
              }
              return current?.rowId === rowId ? null : current;
            });
          }
        : undefined,
    [hasSelectionActions],
  );
  const dismissSelection = useCallback(() => {
    setActiveSelection(null);
  }, []);
  const queryClient = useQueryClient();
  const outlinePrefetchThreadId =
    activeSelection !== null && props.hasOlderTimelineRows
      ? timelineThreadId
      : undefined;
  useEffect(() => {
    if (outlinePrefetchThreadId === undefined) return;
    void fetchThreadConversationOutline(
      queryClient,
      outlinePrefetchThreadId,
    ).catch(() => {});
  }, [outlinePrefetchThreadId, queryClient]);
  const handleSelectionAddToChat = useCallback(
    (
      text: string,
      attachments?: Parameters<ThreadTimelineAddToChatHandler>[1],
      source?: ThreadTimelineAddToChatSource,
    ) => {
      onSelectionAddToChat?.(text, attachments, source);
      setActiveSelection(null);
    },
    [onSelectionAddToChat],
  );
  const selectionAddToChatHandler =
    onSelectionAddToChat === undefined ? undefined : handleSelectionAddToChat;
  const selectionSourceSeqEnd = activeSelection?.selection.sourceSeqEnd;
  const handleSelectionFork =
    onSelectionForkMessage === undefined ||
    activeSelection === null ||
    selectionSourceSeqEnd === undefined
      ? undefined
      : () => {
          const fork = (messageNumber: number | null) =>
            onSelectionForkMessage({
              sourceSeqEnd: selectionSourceSeqEnd,
              context: { text: activeSelection.selection.text, messageNumber },
            });
          const messageNumber = resolveMessageNumber(activeSelection.rowId);
          if (messageNumber instanceof Promise) void messageNumber.then(fork);
          else fork(messageNumber);
        };
  const onOpenPluginPanel = props.onOpenPluginPanel;
  const selectionPluginActions = useMemo<
    readonly ThreadTimelinePluginMessageAction[]
  >(() => {
    if (activeSelection === null) {
      return [];
    }
    return (
      buildRowPluginMessageActions({
        slots: messageActionSlots,
        timelineThreadId,
        message: activeSelection.message,
        selectedText: activeSelection.selection.text,
        openThreadPanel: onOpenPluginPanel,
      }) ?? []
    );
  }, [
    activeSelection,
    messageActionSlots,
    onOpenPluginPanel,
    timelineThreadId,
  ]);
  const staticContextValue = useMemo<TimelineRendererStaticContextValue>(
    () => ({
      canSpawnChild: props.canSpawnChild ?? false,
      getViewRows,
      resolveMessageNumber,
      onForkMessage: props.onForkMessage,
      onEditMessage: props.onEditMessage,
      inlineMessageEditor: props.inlineMessageEditor,
      onMessageAddToChat: props.onMessageAddToChat,
      onSendToMainMessage: props.onSendToMainMessage,
      onSelectionAddToChat: selectionAddToChatHandler,
      pluginMessageActions:
        timelineThreadId === undefined ||
        props.includePluginMessageActions === false
          ? EMPTY_PLUGIN_SLOT_SNAPSHOT.messageActions
          : messageActionSlots,
      consumerMessageActions:
        props.consumerMessageActions ?? EMPTY_CONSUMER_MESSAGE_ACTIONS,
      reportProseSelection,
      threadOriginKind: props.threadOriginKind ?? null,
      onOpenLink: props.onOpenLink,
      onOpenLocalFileLink: props.onOpenLocalFileLink,
      onOpenPluginPanel: props.onOpenPluginPanel,
      onTitleAction: props.onTitleAction,
      projectId,
      resolveImageViewSrc: props.resolveImageViewSrc,
      resolveMentionLink: props.resolveMentionLink,
      resolveSegmentLinkHref,
      resolveUserAttachmentImageSrc: props.resolveUserAttachmentImageSrc,
      threadId: props.threadId,
      workspaceRootPath: props.workspaceRootPath,
    }),
    [
      props.canSpawnChild,
      getViewRows,
      resolveMessageNumber,
      props.onForkMessage,
      props.onEditMessage,
      props.inlineMessageEditor,
      props.onMessageAddToChat,
      props.onSendToMainMessage,
      selectionAddToChatHandler,
      messageActionSlots,
      props.includePluginMessageActions,
      props.consumerMessageActions,
      reportProseSelection,
      props.threadOriginKind,
      timelineThreadId,
      props.onOpenLink,
      props.onOpenLocalFileLink,
      props.onOpenPluginPanel,
      props.onTitleAction,
      projectId,
      props.resolveImageViewSrc,
      props.resolveMentionLink,
      resolveSegmentLinkHref,
      props.resolveUserAttachmentImageSrc,
      props.threadId,
      props.workspaceRootPath,
    ],
  );
  const turnStateContextValue = useMemo<TimelineTurnStateContextValue>(
    () => ({
      initialAutoExpandedRowIds,
      liveAutoExpandedRowIds,
      terminalAutoExpandedRowIds,
    }),
    [
      initialAutoExpandedRowIds,
      liveAutoExpandedRowIds,
      terminalAutoExpandedRowIds,
    ],
  );

  return (
    <MessageDirectiveRegistryProvider registry={messageDirectiveRegistry}>
      <TimelineRendererStaticContext.Provider value={staticContextValue}>
        <LatestActionableAssistantMessageIdContext.Provider
            value={latestActionableAssistantMessageId}
          >
            <LatestActionableUserMessageIdContext.Provider
              value={latestActionableUserMessageId}
            >
              <LatestConversationRowIdContext.Provider
                value={latestConversationRowId}
              >
              <CommandWaitingContext.Provider value={commandWaiting}>
              <PagesContext.Provider value={pages}>
              <StreamingAssistantMessageIdContext.Provider
                value={streamingAssistantMessageId}
              >
                <TimelineTurnStateContext.Provider
                  value={turnStateContextValue}
                >
                  <TimelineWindowingMeasurementsContext.Provider
                    value={windowingMeasurements}
                  >
                    <TimelineWindowingEnabledContext.Provider
                      value={props.timelineWindowingEnabled ?? false}
                    >
                      <AutoHeightContainer
                        disabled={
                          Boolean(props.timelineWindowingEnabled) &&
                          rows.length >= TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT
                        }
                        snapRevision={heightSnapRevision}
                      >
                        <ThreadRunningContext.Provider value={scopeActive}>
                        <NewerStartContext.Provider value={newerStart}>
                        <LatestCloudLoginRowIdContext.Provider
                          value={latestCloudLoginRowId}
                        >
                        <LatestAuthFailureRowIdContext.Provider
                          value={latestAuthFailureRowId}
                        >
                        <LatestErrorRecoveryRowIdContext.Provider
                          value={latestErrorRecoveryRowId}
                        >
                        <LatestPlanLimitRowIdContext.Provider
                          value={latestPlanLimitRowId}
                        >
                        <LatestLocalModelErrorRowIdContext.Provider
                          value={latestLocalModelErrorRowId}
                        >
                        <WaitingAgentSwitchRowIdContext.Provider
                          value={waitingAgentSwitchRowId}
                        >
                        <MemoryOfferProvider
                          threadId={props.threadId}
                          rows={rows}
                        >
                          <TimelineRowsList
                            hasOlderTimelineRows={props.hasOlderTimelineRows}
                            isLoadingOlderTimelineRows={
                              props.isLoadingOlderTimelineRows
                            }
                            navigationTargetRowId={
                              props.timelineNavigationTargetRowId
                            }
                            onLoadOlderRows={props.onLoadOlderRows}
                            rows={rows}
                            scopeActive={scopeActive}
                            showAssistantMessageActions={true}
                            compactActivityIntents={false}
                            spacing="top-level"
                            unreadDividerAutoScroll={
                              props.unreadDividerAutoScroll ?? true
                            }
                            unreadDividerPlacement={
                              props.unreadDividerPlacement ?? null
                            }
                          />
                        </MemoryOfferProvider>
                        </WaitingAgentSwitchRowIdContext.Provider>
                        </LatestLocalModelErrorRowIdContext.Provider>
                        </LatestPlanLimitRowIdContext.Provider>
                        </LatestErrorRecoveryRowIdContext.Provider>
                        </LatestAuthFailureRowIdContext.Provider>
                        </LatestCloudLoginRowIdContext.Provider>
                        </NewerStartContext.Provider>
                        </ThreadRunningContext.Provider>
                      </AutoHeightContainer>
                    </TimelineWindowingEnabledContext.Provider>
                  </TimelineWindowingMeasurementsContext.Provider>
                  {hasSelectionActions ? (
                    <TimelineSelectionMenu
                      selection={activeSelection?.selection ?? null}
                      onAddToChat={
                        activeSelection === null
                          ? undefined
                          : addMessageToChatHandler(
                              selectionAddToChatHandler,
                              activeSelection.rowId,
                              resolveMessageNumber,
                            )
                      }
                      onFork={handleSelectionFork}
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

export const ThreadTimelineRows = memo(ThreadTimelineRowsComponent);
ThreadTimelineRows.displayName = "ThreadTimelineRows";
