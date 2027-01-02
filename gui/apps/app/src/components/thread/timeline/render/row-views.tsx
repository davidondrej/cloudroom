import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isNonExpandableSummary, isRowExpandable, timelineRowRenderSignature, timelineRowsSignature } from "@cloudroom/client-core";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  activityIntentTitleGlyph, analyzeComputerUseChapter, assertNever, findActiveComputerUseChapterId,
  findActiveLatestBundleId, workRowPluginGlyph,
  type ThreadTimelineViewRow, type TimelineTitle, type TimelineViewTurnRow, type TimelineViewWorkRow, type TimelineWorkSummaryRow,
} from "@cloudroom/thread-view";
import { TimelineScrollRestoreRowIdContext, useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body.js";
import type { ThreadTimelineTurnSummaryDetailsQueryIdentity } from "@/hooks/queries/query-keys";
import { useThreadTimelineTurnSummaryDetails } from "@/hooks/queries/thread-queries";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import { recordThreadScrollEvent } from "@/lib/perf";
import { usePluginIconUrl } from "@/lib/plugins/branding";
import { ComputerUseChapterRow } from "../ComputerUseChapterRow.js";
import { ConversationMessageContent } from "../ConversationMessageContent.js";
import { CpuOffer } from "../CpuOffer.js";
import { GpuOffer } from "../GpuOffer.js";
import { MemoryOffer, useMemoryOffer } from "../MemoryOffer.js";
import { MessageColumnWidthContext, useMeasuredWidth } from "../message/action-bar.js";
import {
  NESTED_TIMELINE_GROUP_LINE_CLASS_NAME, timelineRowContainmentStyle,
  TOP_LEVEL_TIMELINE_ROW_INTRINSIC_SIZE_CLASS_NAME, useArmTopLevelTimelineRowContainment,
} from "../model/display-helpers.js";
import type { ThreadTimelineImageViewSrcResolver, ThreadTimelineUnreadDividerPlacement } from "../model/timeline-contracts.js";
import { LiveThinkingCtx, TimelineReasoningDetail, TimelineReasoningPreview } from "../primitives/status-widgets.js";
import { TimelineDetailScroll } from "../scroll/detail-scroll.js";
import { useScrollToSearchedMessage } from "../scroll/search-jump.js";
import {
  TimelineWindowedItemsLoader, TimelineWindowingMeasurementsContext,
  TimelineWindowingScrollRootContext, type TimelineWindowedItemRenderState,
} from "../scroll/windowing-context.js";
import {
  ExpandableTimelineRow, TimelineLeadingIcon, timelineRowHorizontalPaddingClassName,
  TimelineStaticRowHeader, TimelineTitleView, type TimelineRowHorizontalPadding,
} from "../work/row-chrome.js";
import { isPluginRenderableWorkRow, PluginTimelineRendererBody, usePluginTimelineRenderer, WorkRowBody } from "../work/work-bodies.js";
import { matchPostStandardCloudroomCard, matchPreConversationCloudroomCard, useCloudroomCardContext } from "./cloudroom-card-registry.js";
import {
  CommandWaitingContext, EMPTY_ROW_ID_SET, TimelineSearchExpansionContext, TimelineWindowingEnabledContext,
  useStableReadonlySet, useTimelineRendererStaticContext, useTimelineSearchExpansionRowIds, useTimelineTurnStateContext,
} from "./contexts.js";
import { ConversationRow } from "./conversation-row.js";
import {
  buildTimelineRowsListItems, collectFinalAssistantMessageIds, estimateTimelineWindowedRowHeight, fallbackWorkRowGlyph,
  getTimelineRowTitleRenderState, isActiveLatestBundleSummary, leadingIconClassNameForRow, leadingIconForRow,
  leadingIconStyleForRow, pastRowDimClassName, timelineRowHorizontalPadding, timelineRowsListGapClassName,
  timelineRowsListItemKey, TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT, withoutErrorWord, type TimelineRowsListSpacing,
} from "./projection.js";

interface RowViewProps {
  activeComputerUseChapterId: string | null;
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  isFinalAssistantMessage?: boolean;
  row: ThreadTimelineViewRow;
  scopeActive: boolean;
  showAssistantMessageActions: boolean;
  spacing: TimelineRowsListSpacing;
}

interface ExpandableRowViewProps {
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  scopeActive: boolean;
  showAssistantMessageActions: boolean;
  title: TimelineTitle;
  horizontalPadding: TimelineRowHorizontalPadding;
  row: Exclude<ThreadTimelineViewRow, { kind: "conversation" }>;
}

const sameRowSig = (a: ThreadTimelineViewRow, b: ThreadTimelineViewRow) =>
  a === b || timelineRowRenderSignature(a) === timelineRowRenderSignature(b);

function WorkRowBodySlot({
  row, resolveImageViewSrc, workspaceRootPath,
}: {
  row: TimelineViewWorkRow;
  resolveImageViewSrc: ThreadTimelineImageViewSrcResolver | undefined;
  workspaceRootPath: string | undefined;
}) {
  const pluginSlot = usePluginTimelineRenderer(row);
  const renderNative = useCallback(
    () => <WorkRowBody row={row} resolveImageViewSrc={resolveImageViewSrc} workspaceRootPath={workspaceRootPath} />,
    [resolveImageViewSrc, row, workspaceRootPath],
  );
  return pluginSlot && isPluginRenderableWorkRow(row)
    ? <PluginTimelineRendererBody row={row} slot={pluginSlot} original={renderNative} />
    : renderNative();
}

function LazyTurnChildren({ compactActivityIntents, row, showAssistantMessageActions }: {
  compactActivityIntents: boolean;
  row: TimelineViewTurnRow;
  showAssistantMessageActions: boolean;
}) {
  const { getViewRows, threadId } = useTimelineRendererStaticContext();
  const queryId = useMemo<ThreadTimelineTurnSummaryDetailsQueryIdentity>(
    () => ({ sourceSeqStart: row.sourceSeqStart, sourceSeqEnd: row.sourceSeqEnd, threadId: threadId ?? row.threadId, turnId: row.turnId }),
    [row.sourceSeqEnd, row.sourceSeqStart, row.threadId, row.turnId, threadId],
  );
  const { data, isError, refetch } = useThreadTimelineTurnSummaryDetails(queryId);
  const retry = useCallback(() => void refetch(), [refetch]);
  const projected = data ? getViewRows(data.rows, { closedScope: true }) : null;

  if (!projected && isError) {
    return (
      <div className="flex items-center gap-2 text-sm text-destructive-text">
        <span>Failed to load turn details.</span>
        <Button type="button" variant="outline" size="sm" onClick={retry} className="h-7 cursor-pointer border-destructive px-2 text-destructive hover:text-destructive">
          <Icon name="RotateCcw" />Retry
        </Button>
      </div>
    );
  }
  if (!projected) return <div className="text-sm text-muted-foreground">Loading turn details...</div>;
  return (
    <TimelineRowsList
      rows={projected} scopeActive={false} showAssistantMessageActions={showAssistantMessageActions}
      compactActivityIntents={compactActivityIntents} spacing="nested" className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}
      unreadDividerAutoScroll={false} unreadDividerPlacement={null}
    />
  );
}

function ExpandableRowBody({ activeLatestBundleId, compactActivityIntents, row, showAssistantMessageActions }: {
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  row: ThreadTimelineViewRow;
  showAssistantMessageActions: boolean;
}) {
  const ctx = useTimelineRendererStaticContext();
  switch (row.kind) {
    case "bundle-summary":
    case "step-summary": {
      const inner = (
        <TimelineRowsList
          rows={row.children} scopeActive={false} showAssistantMessageActions={showAssistantMessageActions}
          compactActivityIntents spacing="bundle" unreadDividerAutoScroll={false} unreadDividerPlacement={null}
        />
      );
      if (!isNonExpandableSummary(row.children)) return inner;
      return (
        <TimelineDetailScroll size="summary" streaming={row.kind === "bundle-summary" && row.id === activeLatestBundleId} contentKey={timelineRowsSignature(row.children)}>
          {inner}
        </TimelineDetailScroll>
      );
    }
    case "turn": {
      const showNestedActions = showAssistantMessageActions && row.status === "pending";
      return row.children === null ? (
        <LazyTurnChildren row={row} compactActivityIntents={compactActivityIntents} showAssistantMessageActions={showNestedActions} />
      ) : (
        <TimelineRowsList
          rows={row.children} scopeActive={false} showAssistantMessageActions={showNestedActions}
          compactActivityIntents={compactActivityIntents} spacing="nested" className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}
          unreadDividerAutoScroll={false} unreadDividerPlacement={null}
        />
      );
    }
    case "work":
      if (row.workKind === "delegation") {
        const running = row.status === "pending";
        return (
          <TimelineDetailScroll size="delegation" streaming={running} contentKey={`${timelineRowsSignature(row.childRows)}|${row.output.length}`} className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}>
            <div className="flex flex-col gap-3">
              {row.childRows.length > 0 ? (
                <TimelineRowsList
                  rows={row.childRows} scopeActive={running} showAssistantMessageActions={false}
                  compactActivityIntents={false} spacing="nested" unreadDividerAutoScroll={false} unreadDividerPlacement={null}
                />
              ) : null}
              {row.output.trim().length > 0 ? (
                <ConversationMessageContent
                  role="assistant" attachments={null} id={row.id} onOpenLink={ctx.onOpenLink}
                  onOpenLocalFileLink={ctx.onOpenLocalFileLink} projectId={ctx.projectId}
                  resolveUserAttachmentImageSrc={ctx.resolveUserAttachmentImageSrc} showActions={false}
                  mobileActionDisplay="overflow" streaming={running} text={row.output}
                  threadId={row.threadId} turnId={row.turnId} workspaceRootPath={ctx.workspaceRootPath}
                />
              ) : null}
            </div>
          </TimelineDetailScroll>
        );
      }
      return <WorkRowBodySlot row={row} resolveImageViewSrc={ctx.resolveImageViewSrc} workspaceRootPath={ctx.workspaceRootPath} />;
    case "system":
      if (!row.detail) return null;
      if (row.systemKind === "operation" && row.operationKind === "reasoning") {
        return <TimelineReasoningDetail text={row.detail} />;
      }
      return (
        <TimelineDetailScroll size="base" streaming={row.status === "pending"} contentKey={row.detail} className="overflow-hidden rounded-lg border border-[color:color-mix(in_oklch,var(--ink)_11%,var(--canvas))] bg-card">
          <pre className="whitespace-pre-wrap break-words px-4 py-3 font-mono text-xs leading-tight text-subtle-foreground opacity-70">{row.detail}</pre>
        </TimelineDetailScroll>
      );
    case "conversation":
      return null;
    default:
      return assertNever(row);
  }
}

function ComputerUseChapterSlot({ row, active, horizontalPadding }: {
  row: TimelineWorkSummaryRow;
  active: boolean;
  horizontalPadding: TimelineRowHorizontalPadding;
}) {
  const ctx = useTimelineRendererStaticContext();
  const { initialAutoExpandedRowIds, liveAutoExpandedRowIds } = useTimelineTurnStateContext();
  const searchExpanded = useContext(TimelineSearchExpansionContext);
  const renderWorkRowBody = useCallback(
    (workRow: TimelineViewWorkRow) => (
      <WorkRowBodySlot row={workRow} resolveImageViewSrc={ctx.resolveImageViewSrc} workspaceRootPath={ctx.workspaceRootPath} />
    ),
    [ctx.resolveImageViewSrc, ctx.workspaceRootPath],
  );
  return (
    <ComputerUseChapterRow
      row={row} active={active} horizontalPadding={horizontalPadding}
      autoExpanded={liveAutoExpandedRowIds.has(row.id) || initialAutoExpandedRowIds.has(row.id)}
      forceExpanded={searchExpanded.has(row.id)}
      resolveImageViewSrc={ctx.resolveImageViewSrc} workspaceRootPath={ctx.workspaceRootPath}
      renderWorkRowBody={renderWorkRowBody} onTitleAction={ctx.onTitleAction} resolveSegmentLinkHref={ctx.resolveSegmentLinkHref}
    />
  );
}

const MemoizedExpandableRowView = memo(
  function ExpandableRowView({
    activeLatestBundleId, compactActivityIntents, scopeActive, showAssistantMessageActions, title, horizontalPadding, row,
  }: ExpandableRowViewProps) {
    const { onTitleAction, resolveSegmentLinkHref } = useTimelineRendererStaticContext();
    const { initialAutoExpandedRowIds, liveAutoExpandedRowIds, terminalAutoExpandedRowIds } = useTimelineTurnStateContext();
    const searchExpanded = useContext(TimelineSearchExpansionContext);

    const renderBody = useCallback(
      () => <ExpandableRowBody activeLatestBundleId={activeLatestBundleId} row={row} compactActivityIntents={compactActivityIntents} showAssistantMessageActions={showAssistantMessageActions} />,
      [activeLatestBundleId, compactActivityIntents, row, showAssistantMessageActions],
    );
    const iconUrl = usePluginIconUrl(row.kind === "work" ? workRowPluginGlyph(row) : undefined);
    const memoryOffer = useMemoryOffer(row.id);
    const liveThinking = useContext(LiveThinkingCtx);
    const thought = row.kind === "system" && row.systemKind === "operation" && row.operationKind === "reasoning" ? row : null;
    const chip = memoryOffer ? (
      <MemoryOffer threadId={row.threadId} offer={memoryOffer} className="ml-0.5" />
    ) : row.kind === "work" && row.workKind === "command" && row.status === "pending" && row.approvalStatus !== "waiting_for_approval" ? (
      <GpuOffer
        threadId={row.threadId} itemId={row.callId} startedAt={row.startedAt} className="ml-0.5"
        otherwise={<CpuOffer threadId={row.threadId} itemId={row.callId} startedAt={row.startedAt} className="ml-0.5" />}
      />
    ) : null;

    return (
      <ExpandableTimelineRow
        reasoningExpansionKey={thought ? (thought.reasoningId ?? thought.id) : undefined}
        collapsedHint={liveThinking && thought?.detail ? <TimelineReasoningPreview text={thought.detail} /> : undefined}
        title={title}
        titleContent={
          chip ? (
            <>
              <TimelineTitleView title={memoryOffer ? withoutErrorWord(title, row) : title} onTitleAction={onTitleAction} resolveSegmentLinkHref={resolveSegmentLinkHref} />
              {chip}
            </>
          ) : undefined
        }
        summaryClassName={memoryOffer ? undefined : pastRowDimClassName({ activeLatestBundleId, row, scopeActive })}
        horizontalPadding={horizontalPadding}
        leadingIcon={leadingIconForRow(row)}
        leadingIconFallback={row.kind === "work" ? fallbackWorkRowGlyph(row) : undefined}
        leadingIconUrl={iconUrl}
        leadingIconStyle={leadingIconStyleForRow(row)}
        leadingIconClassName={leadingIconClassNameForRow(row)}
        autoExpanded={liveAutoExpandedRowIds.has(row.id) || initialAutoExpandedRowIds.has(row.id) || (row.kind === "work" && row.workKind === "image-generation")}
        forceExpanded={searchExpanded.has(row.id)}
        terminalAutoExpanded={terminalAutoExpandedRowIds.has(row.id)}
        onTitleAction={onTitleAction}
        resolveSegmentLinkHref={resolveSegmentLinkHref}
        renderBody={renderBody}
      />
    );
  },
  (a, b) =>
    a.activeLatestBundleId === b.activeLatestBundleId && a.compactActivityIntents === b.compactActivityIntents &&
    a.scopeActive === b.scopeActive && a.showAssistantMessageActions === b.showAssistantMessageActions &&
    a.title === b.title && a.horizontalPadding === b.horizontalPadding && sameRowSig(a.row, b.row),
);

const MemoizedRowView = memo(
  function TimelineRowView({
    activeComputerUseChapterId, activeLatestBundleId, compactActivityIntents,
    isFinalAssistantMessage, row, scopeActive, showAssistantMessageActions, spacing,
  }: RowViewProps) {
    const padding = timelineRowHorizontalPadding(spacing);
    const { onTitleAction, resolveSegmentLinkHref } = useTimelineRendererStaticContext();
    const commandWaiting = useContext(CommandWaitingContext);
    const cardCtx = useCloudroomCardContext(row, spacing, padding);
    const pluginSlot = usePluginTimelineRenderer(row.kind === "work" ? row : null);
    const iconUrl = usePluginIconUrl(row.kind === "work" ? workRowPluginGlyph(row) : undefined);

    const cardHit = matchPreConversationCloudroomCard(cardCtx);
    if (cardHit) return cardHit.node;

    if (row.kind === "conversation") {
      return <ConversationRow isFinalAssistantMessage={isFinalAssistantMessage} row={row} showAssistantMessageActions={showAssistantMessageActions} />;
    }

    if (row.kind === "bundle-summary" || row.kind === "step-summary") {
      const liveChapter =
        scopeActive &&
        (row.status === "pending" || row.id === activeComputerUseChapterId || isActiveLatestBundleSummary({ activeLatestBundleId, row, scopeActive }));
      if (analyzeComputerUseChapter(row, { active: liveChapter }) !== null) {
        return <ComputerUseChapterSlot row={row} active={liveChapter} horizontalPadding={padding} />;
      }
    }

    const titleState = getTimelineRowTitleRenderState({
      activeLatestBundleId, compactActivityIntents, row, scopeActive,
      waitsForComputer: commandWaiting && row.kind === "work" && row.status === "pending",
    });

    if (titleState.kind === "compact-activity-intents") {
      const dim = pastRowDimClassName({ activeLatestBundleId, row, scopeActive });
      return (
        <>
          {titleState.titles.map((entry) => (
            <TimelineStaticRowHeader key={entry.id} horizontalPadding={padding} className={dim}>
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                <Icon name={activityIntentTitleGlyph(entry)} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <TimelineTitleView title={entry.title} onTitleAction={onTitleAction} resolveSegmentLinkHref={resolveSegmentLinkHref} />
              </span>
            </TimelineStaticRowHeader>
          ))}
        </>
      );
    }

    const cliCard = matchPostStandardCloudroomCard(row, cardCtx.padClass);
    if (cliCard) return cliCard;

    if (!isRowExpandable(row) && !pluginSlot) {
      return (
        <TimelineStaticRowHeader horizontalPadding={padding} className={pastRowDimClassName({ activeLatestBundleId, row, scopeActive })}>
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
            <TimelineLeadingIcon icon={leadingIconForRow(row)} iconUrl={iconUrl} style={leadingIconStyleForRow(row)} className={leadingIconClassNameForRow(row)} />
            <TimelineTitleView title={titleState.title} onTitleAction={onTitleAction} resolveSegmentLinkHref={resolveSegmentLinkHref} />
          </span>
        </TimelineStaticRowHeader>
      );
    }

    return (
      <MemoizedExpandableRowView
        activeLatestBundleId={activeLatestBundleId} row={row} scopeActive={scopeActive}
        showAssistantMessageActions={showAssistantMessageActions} title={titleState.title}
        horizontalPadding={padding} compactActivityIntents={compactActivityIntents}
      />
    );
  },
  (a, b) =>
    a.compactActivityIntents === b.compactActivityIntents && a.isFinalAssistantMessage === b.isFinalAssistantMessage &&
    a.scopeActive === b.scopeActive && a.showAssistantMessageActions === b.showAssistantMessageActions &&
    a.spacing === b.spacing && a.activeComputerUseChapterId === b.activeComputerUseChapterId &&
    a.activeLatestBundleId === b.activeLatestBundleId && sameRowSig(a.row, b.row),
);

function UnreadDividerRow({ autoScroll, claimAutoScroll }: { autoScroll: boolean; claimAutoScroll: () => boolean }) {
  const { threadId } = useTimelineRendererStaticContext();
  const scrollAnchor = useBottomAnchoredScroll();
  const lineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!autoScroll || !scrollAnchor) return;
    const timer = window.setTimeout(() => {
      const node = lineRef.current;
      if (!node || !claimAutoScroll()) return;
      const el = scrollAnchor.getScrollElement();
      const fromTop = el ? Math.round(el.scrollTop) : -1;
      const maxBefore = el ? Math.round(Math.max(0, el.scrollHeight - el.clientHeight)) : -1;
      scrollAnchor.scrollElementIntoViewClampedToMaxScroll({ element: node });
      const toTop = el ? Math.round(el.scrollTop) : -1;
      recordThreadScrollEvent({ threadId, detail: `unread_divider from=${fromTop} to=${toTop} max=${maxBefore}` });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoScroll, claimAutoScroll, scrollAnchor, threadId]);

  return (
    <div ref={lineRef} role="separator" aria-label="New messages" className="flex items-center gap-2 px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-timeline-accent" data-testid="thread-unread-divider">
      <span className="shrink-0">New</span>
      <span className="h-px min-w-0 flex-1 bg-timeline-accent" aria-hidden />
    </div>
  );
}

function WarningGroupRow({ rowProps, rows }: { rowProps: Omit<RowViewProps, "row">; rows: readonly ThreadTimelineViewRow[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <div className={timelineRowHorizontalPaddingClassName(timelineRowHorizontalPadding(rowProps.spacing))}>
        <button
          type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-sm leading-5 text-muted-foreground transition-colors hover:text-foreground"
        >
          <Icon name="AlertTriangle" className="size-3.5" />
          {rows.length === 1 ? "1 warning" : `${rows.length} warnings`}
          <Icon name="ChevronRight" className={cn("size-3 transition-transform", open && "rotate-90")} />
        </button>
      </div>
      {open ? rows.map((row) => <MemoizedRowView key={row.id} {...rowProps} row={row} />) : null}
    </div>
  );
}

function RowShell({ children, row, spacing, windowedState }: {
  children: ReactNode;
  row: ThreadTimelineViewRow;
  spacing: TimelineRowsListSpacing;
  windowedState: TimelineWindowedItemRenderState;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const mergedRef = useComposedRefs(shellRef, windowedState.itemRef);
  const useContainment = spacing === "top-level" && !windowedState.windowingEnabled;
  useArmTopLevelTimelineRowContainment(shellRef, useContainment);

  return (
    <div
      ref={mergedRef}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind === "conversation" ? row.role : row.kind === "work" ? row.workKind : row.kind}
      data-timeline-row-seq={row.sourceSeqStart}
      data-timeline-window-key={row.id}
      data-index={windowedState.itemIndex}
      className={useContainment ? TOP_LEVEL_TIMELINE_ROW_INTRINSIC_SIZE_CLASS_NAME : undefined}
      style={windowedState.itemStyle ?? (useContainment ? timelineRowContainmentStyle(row) : undefined)}
    >
      {children}
    </div>
  );
}

export function TimelineRowsList({
  compactActivityIntents, hasOlderTimelineRows, isLoadingOlderTimelineRows, navigationTargetRowId, onLoadOlderRows,
  rows, scopeActive, showAssistantMessageActions, spacing, className, unreadDividerAutoScroll, unreadDividerPlacement,
}: {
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
}) {
  const { threadId } = useTimelineRendererStaticContext();
  const scrollAnchor = useBottomAnchoredScroll();
  const restoreRowId = useContext(TimelineScrollRestoreRowIdContext);
  const detailScrollRoot = useContext(TimelineWindowingScrollRootContext);
  const windowingEnabled = useContext(TimelineWindowingEnabledContext);
  const parentMeasurements = useContext(TimelineWindowingMeasurementsContext);
  const [localMeasurements] = useState(() => new Map<string, number>());
  const measurements = parentMeasurements ?? localMeasurements;

  const scrolledDividerRef = useRef<string | null>(null);
  const dividerKey = unreadDividerPlacement
    ? `${threadId ?? ""}:${unreadDividerPlacement.kind === "before-first" ? "before-first" : unreadDividerPlacement.cutoffAt}`
    : null;
  const claimDividerScroll = useCallback(() => {
    if (!dividerKey || scrolledDividerRef.current === dividerKey) return false;
    scrolledDividerRef.current = dividerKey;
    return true;
  }, [dividerKey]);

  const searchExpanded = useStableReadonlySet(useTimelineSearchExpansionRowIds(rows));
  useScrollToSearchedMessage(rows, threadId, { hasOlderRows: hasOlderTimelineRows, isLoadingOlderRows: isLoadingOlderTimelineRows, onLoadOlderRows });

  const activeLatestBundleId = useMemo(() => findActiveLatestBundleId(rows), [rows]);
  const activeComputerUseChapterId = useMemo(() => findActiveComputerUseChapterId(rows), [rows]);
  const finalAssistantIds = useMemo(
    () => (spacing === "top-level" ? collectFinalAssistantMessageIds(rows) : EMPTY_ROW_ID_SET),
    [rows, spacing],
  );
  const items = useMemo(() => buildTimelineRowsListItems({ rows, scopeActive, unreadDividerPlacement }), [rows, scopeActive, unreadDividerPlacement]);
  const itemKeys = useMemo(() => items.map(timelineRowsListItemKey), [items]);

  const pinnedKeys = useMemo(() => {
    const keys = new Set<string>(searchExpanded);
    const last = items.at(-1);
    if (last) keys.add(timelineRowsListItemKey(last));
    if (activeComputerUseChapterId) keys.add(activeComputerUseChapterId);
    for (const item of items) if (item.kind === "unread-divider") keys.add(`divider:${item.id}`);
    if (spacing === "top-level" && restoreRowId) keys.add(restoreRowId);
    if (spacing === "top-level" && windowingEnabled && navigationTargetRowId != null) keys.add(navigationTargetRowId);
    return keys;
  }, [activeComputerUseChapterId, items, navigationTargetRowId, restoreRowId, searchExpanded, spacing, windowingEnabled]);

  const isTopLevel = spacing === "top-level";
  const { measureRef: colWidthRef, width: colWidth } = useMeasuredWidth({ enabled: isTopLevel });
  const colWidthCtx = useMemo(() => ({ width: colWidth }), [colWidth]);

  return (
    <TimelineSearchExpansionContext.Provider value={searchExpanded}>
      <MessageColumnWidthContext.Provider value={isTopLevel ? colWidthCtx : null}>
        <div
          ref={isTopLevel ? colWidthRef : undefined}
          className={cn("flex min-w-0 flex-col [&_button:not(:disabled)]:cursor-pointer", timelineRowsListGapClassName(spacing), className)}
          data-timeline-row-list={spacing}
        >
          <TimelineWindowedItemsLoader
            enabled={windowingEnabled}
            alwaysMountedKeys={pinnedKeys}
            estimateItemHeight={(idx) => (items[idx]?.kind === "row" ? estimateTimelineWindowedRowHeight(items[idx].row, spacing) : 28)}
            gap={spacing === "bundle" ? 0 : 8}
            getScrollElement={detailScrollRoot?.getScrollElement ?? scrollAnchor?.getScrollElement ?? null}
            itemKeys={itemKeys}
            measurements={measurements}
            minItemCount={isTopLevel ? TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT : 20}
            scrollLogThreadId={isTopLevel ? threadId : undefined}
            renderItem={(idx, winState) => {
              const item = items[idx];
              if (!item) return null;
              if (item.kind === "unread-divider") {
                return (
                  <div key={item.id} ref={winState.itemRef} data-index={winState.itemIndex} data-timeline-window-key={`divider:${item.id}`} style={winState.itemStyle}>
                    <UnreadDividerRow autoScroll={unreadDividerAutoScroll} claimAutoScroll={claimDividerScroll} />
                  </div>
                );
              }
              const sharedProps = { activeComputerUseChapterId, activeLatestBundleId, compactActivityIntents, scopeActive, showAssistantMessageActions, spacing };
              if (item.kind === "warning-group") {
                return (
                  <RowShell key={item.id} row={item.rows[0]!} spacing={spacing} windowedState={winState}>
                    <WarningGroupRow rows={item.rows} rowProps={sharedProps} />
                  </RowShell>
                );
              }
              return (
                <RowShell key={item.row.id} row={item.row} spacing={spacing} windowedState={winState}>
                  <MemoizedRowView {...sharedProps} isFinalAssistantMessage={finalAssistantIds.has(item.row.id)} row={item.row} />
                </RowShell>
              );
            }}
          />
        </div>
      </MessageColumnWidthContext.Provider>
    </TimelineSearchExpansionContext.Provider>
  );
}
