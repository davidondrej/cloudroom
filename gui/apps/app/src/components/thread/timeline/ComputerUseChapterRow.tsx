import {
  createContext,
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  analyzeComputerUseChapter,
  buildTimelineRowTitle,
  durationToCompactString,
  extractFirstThoughtLine,
  workRowGlyph,
  type ComputerUseChapterItem,
  type TimelineViewWorkRow,
  type TimelineWorkSummaryRow,
} from "@cloudroom/thread-view";
import type { TimelineSystemRow } from "@cloudroom/server-contract";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { timelineRowsSignature } from "@cloudroom/client-core";
import { useComputerUseActivity } from "@/lib/computer-use-active";
import { useCommandWaiting } from "@/hooks/queries/cloudroom-queries";
import { useSecondTick } from "@/hooks/useSecondTick";
import { LiveDurationText } from "./LiveDurationText.js";
import { TimelineDetailScroll } from "./TimelineDetailScroll.js";
import { TimelineReasoningDetail } from "./TimelineReasoningDetail.js";
import { WorkRowBody } from "./TimelineRowDetails.js";
import {
  timelineRowHorizontalPaddingClassName,
  type TimelineRowHorizontalPadding,
} from "./TimelineRowHeader.js";
import {
  TimelineTitleView,
  type TimelineTitleActionResolver,
  type TimelineTitleLinkResolver,
} from "./TimelineTitleView.js";
import type { ThreadTimelineImageViewSrcResolver } from "./types.js";

/** The thread asks to allow computer use. Until the answer, no chapter is live. */
export const ComputerUseWaitsContext = createContext(false);

export interface ComputerUseChapterRowProps {
  row: TimelineWorkSummaryRow;
  active: boolean;
  horizontalPadding: TimelineRowHorizontalPadding;
  autoExpanded?: boolean;
  forceExpanded?: boolean;
  resolveImageViewSrc?: ThreadTimelineImageViewSrcResolver;
  workspaceRootPath: string | undefined;
  renderWorkRowBody?: (workRow: TimelineViewWorkRow) => ReactNode;
  onTitleAction?: TimelineTitleActionResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
}

function LiveChapterDuration({ startedAt }: { startedAt: number }) {
  const elapsedMs = useSecondTick() - startedAt;
  if (elapsedMs <= 1_000) return null;
  return (
    <>
      <span aria-hidden>·</span>
      <span>{durationToCompactString(elapsedMs)}</span>
    </>
  );
}

function ThoughtTraceRow({
  thought,
  forceExpanded = false,
}: {
  thought: Extract<TimelineSystemRow, { systemKind: "operation" }>;
  forceExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const line = extractFirstThoughtLine(thought.detail);
  if (!line || !thought.detail) return null;
  const isOpen = forceExpanded || expanded;

  return (
    <div
      className="min-w-0"
      data-timeline-row-id={thought.id}
      data-timeline-row-seq={thought.sourceSeqStart}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setExpanded((prev) => !prev)}
        className="group flex w-full min-w-0 cursor-pointer items-center gap-2 py-0.5 text-left text-[13px] leading-5 text-foreground/85 transition-colors hover:text-foreground focus-visible:outline-none"
      >
        <Icon
          name="AiBrain01"
          className="size-3.5 shrink-0 text-muted-foreground/75 transition-colors group-hover:text-muted-foreground"
          aria-hidden
        />
        <span className="min-w-0 truncate">{line}</span>
      </button>
      {isOpen ? (
        <div className="mt-1 mb-1">
          <TimelineReasoningDetail text={thought.detail} />
        </div>
      ) : null}
    </div>
  );
}

function ComputerUseActionRow({
  item,
  resolveImageViewSrc,
  workspaceRootPath,
  renderWorkRowBody,
  onTitleAction,
  resolveSegmentLinkHref,
  waitsForComputer,
}: {
  item: ComputerUseChapterItem;
  waitsForComputer: boolean;
  resolveImageViewSrc?: ThreadTimelineImageViewSrcResolver;
  workspaceRootPath: string | undefined;
  renderWorkRowBody?: (workRow: TimelineViewWorkRow) => ReactNode;
  onTitleAction?: TimelineTitleActionResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
}) {
  const [expanded, setExpanded] = useState(false);
  const { row, action } = item;
  const isPending = row.status === "pending";
  const isError = row.status === "error";
  const isInterrupted = row.status === "interrupted";

  const iconName: IconName =
    action?.glyph ??
    workRowGlyph(row, (glyph): glyph is string => glyph.length > 0);

  const completedAt =
    "completedAt" in row && row.completedAt !== null ? row.completedAt : null;
  const durationMs =
    !isPending && completedAt !== null ? completedAt - row.startedAt : null;

  const fallbackTitle = useMemo(
    () =>
      action === null
        ? buildTimelineRowTitle(row, {
            summaryStyle: "bundle",
            workStyle: "default",
          })
        : null,
    [action, row],
  );

  return (
    <div
      className="min-w-0"
      data-timeline-row-id={row.id}
      data-timeline-row-seq={row.sourceSeqStart}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="group flex w-full min-w-0 cursor-pointer items-center gap-2 py-0.5 text-left text-[13px] leading-5 transition-colors focus-visible:outline-none"
      >
        <Icon
          name={iconName}
          className={cn(
            "size-3.5 shrink-0",
            isPending
              ? "bb-sidebar-computer-use-laptop"
              : "text-muted-foreground/60 transition-colors group-hover:text-muted-foreground",
          )}
          aria-hidden
        />
        {action !== null ? (
          <span className="flex min-w-0 items-baseline gap-1.5 truncate">
            <span
              className={cn(
                "shrink-0",
                isPending
                  ? "text-foreground/75"
                  : "text-muted-foreground/65 transition-colors group-hover:text-muted-foreground",
              )}
            >
              {!isPending
                ? action.completedLabel
                : waitsForComputer && action.onMac
                  ? "Waiting for your computer:"
                  : action.pendingLabel}
            </span>
            <span
              className={cn(
                "min-w-0 truncate",
                isPending
                  ? "font-medium text-foreground"
                  : "text-muted-foreground/85 transition-colors group-hover:text-foreground/90",
              )}
            >
              {action.target}
            </span>
          </span>
        ) : fallbackTitle !== null ? (
          <span className="min-w-0 truncate text-muted-foreground/80">
            <TimelineTitleView
              title={fallbackTitle}
              onTitleAction={onTitleAction}
              resolveSegmentLinkHref={resolveSegmentLinkHref}
            />
          </span>
        ) : null}

        {isPending ? (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground/60">
            <LiveDurationText startedAt={row.startedAt} />
          </span>
        ) : isError ? (
          <span className="shrink-0 text-xs text-muted-foreground/60">
            {durationMs !== null && durationMs > 1_000
              ? `${durationToCompactString(durationMs)}, error`
              : "error"}
          </span>
        ) : isInterrupted ? (
          <span className="shrink-0 text-xs text-muted-foreground/60">
            interrupted
          </span>
        ) : durationMs !== null && durationMs > 1_000 ? (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground/50">
            {durationToCompactString(durationMs)}
          </span>
        ) : null}
      </button>

      {expanded ? (
        <div className="mt-1.5 pb-1">
          {renderWorkRowBody ? (
            renderWorkRowBody(row)
          ) : (
            <WorkRowBody
              row={row}
              resolveImageViewSrc={resolveImageViewSrc}
              workspaceRootPath={workspaceRootPath}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}

function ComputerUseChapterRowComponent({
  row,
  active: isLatest,
  horizontalPadding,
  autoExpanded = false,
  forceExpanded = false,
  resolveImageViewSrc,
  workspaceRootPath,
  renderWorkRowBody,
  onTitleAction,
  resolveSegmentLinkHref,
}: ComputerUseChapterRowProps) {
  const active = !useContext(ComputerUseWaitsContext) && isLatest;
  const activity = useComputerUseActivity(row.threadId);
  const waitsForComputer = useCommandWaiting(row.threadId);
  const chapter = useMemo(
    () =>
      analyzeComputerUseChapter(row, {
        active,
        activeAppName: active ? (activity?.appName ?? null) : null,
      }),
    [active, activity?.appName, row],
  );

  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const isExpanded =
    forceExpanded || (manualOverride ?? (active || autoExpanded));

  const handleToggle = useCallback(() => {
    setManualOverride(!isExpanded);
  }, [isExpanded]);

  const contentKey = useMemo(
    () => timelineRowsSignature(row.children),
    [row.children],
  );

  if (!chapter) return null;

  const paddingClass = timelineRowHorizontalPaddingClassName(horizontalPadding);
  const durationMs =
    !active && chapter.completedAt !== null
      ? chapter.completedAt - chapter.startedAt
      : null;

  let errorCount = 0;
  let interruptedCount = 0;
  for (const child of chapter.allWorkRows) {
    if (child.status === "error") errorCount += 1;
    if (child.status === "interrupted") interruptedCount += 1;
  }

  const countLabel = `${chapter.actionCount} ${chapter.actionCount === 1 ? "action" : "actions"}`;
  const thoughtsToShow =
    forceExpanded && chapter.thoughts.length > 1
      ? chapter.thoughts
      : chapter.latestThought
        ? [chapter.latestThought]
        : [];

  return (
    <div
      className={cn("w-full min-w-0", paddingClass)}
      data-computer-use-chapter={active ? "active" : "completed"}
    >
      <button
        type="button"
        aria-expanded={isExpanded}
        onClick={handleToggle}
        className="group flex w-full min-w-0 cursor-pointer items-center gap-2 py-0.5 text-left leading-5 focus-visible:outline-none"
      >
        <Icon
          name="Laptop"
          className={cn(
            "size-3.5 shrink-0",
            active
              ? "bb-sidebar-computer-use-laptop"
              : "bb-timeline-cu-laptop-done",
          )}
          aria-hidden
        />
        <span
          className={cn(
            "min-w-0 truncate text-sm font-medium",
            active ? "text-foreground" : "text-foreground/90",
          )}
        >
          {chapter.headline}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 text-xs tabular-nums",
            active ? "bb-timeline-cu-meta" : "text-muted-foreground/70",
          )}
        >
          <span>{countLabel}</span>
          {active ? (
            <LiveChapterDuration startedAt={chapter.startedAt} />
          ) : durationMs !== null && durationMs > 1_000 ? (
            <>
              <span aria-hidden>·</span>
              <span>{durationToCompactString(durationMs)}</span>
            </>
          ) : null}
          {errorCount > 0 ? (
            <>
              <span aria-hidden>·</span>
              <span>
                {errorCount} {errorCount === 1 ? "error" : "errors"}
              </span>
            </>
          ) : null}
          {interruptedCount > 0 ? (
            <>
              <span aria-hidden>·</span>
              <span>interrupted</span>
            </>
          ) : null}
        </span>

        {active ? (
          <Icon
            name="Loading"
            className="bb-sidebar-computer-use-spinner ml-auto size-3.5 shrink-0 animate-spin"
            aria-hidden
          />
        ) : (
          <Icon
            name={isExpanded ? "ChevronDown" : "ChevronRight"}
            className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-muted-foreground"
            aria-hidden
          />
        )}
      </button>

      {!isExpanded && !active && chapter.latestThoughtLine ? (
        <button
          type="button"
          onClick={handleToggle}
          className="bb-timeline-cu-rail-done ml-[6px] mt-1 block w-[calc(100%-6px)] cursor-pointer pl-4 py-0.5 text-left text-[13px] leading-5 text-muted-foreground/80 transition-colors hover:text-foreground/85 focus-visible:outline-none"
        >
          <span className="block truncate">{chapter.latestThoughtLine}</span>
        </button>
      ) : null}

      {isExpanded ? (
        <div
          className={cn(
            "ml-[6px] mt-1.5 min-w-0",
            active
              ? "relative pl-4"
              : "bb-timeline-cu-rail-done pl-4",
          )}
        >
          {active ? (
            <div
              aria-hidden
              className="bb-timeline-cu-spine pointer-events-none absolute bottom-0.5 left-0 top-0.5 w-[2px] rounded-full"
            />
          ) : null}

          {thoughtsToShow.length > 0 ? (
            <div className="mb-1 flex flex-col gap-1">
              {thoughtsToShow.map((thought) => (
                <ThoughtTraceRow
                  key={thought.id}
                  thought={thought}
                  forceExpanded={forceExpanded}
                />
              ))}
            </div>
          ) : null}

          <TimelineDetailScroll
            size="summary"
            overflowX="hidden"
            streaming={active}
            contentKey={contentKey}
          >
            <div className="flex flex-col gap-1 py-0.5">
              {chapter.visibleItems.map((item) => (
                <ComputerUseActionRow
                  key={item.row.id}
                  item={item}
                  waitsForComputer={waitsForComputer}
                  resolveImageViewSrc={resolveImageViewSrc}
                  workspaceRootPath={workspaceRootPath}
                  renderWorkRowBody={renderWorkRowBody}
                  onTitleAction={onTitleAction}
                  resolveSegmentLinkHref={resolveSegmentLinkHref}
                />
              ))}
            </div>
          </TimelineDetailScroll>
        </div>
      ) : null}
    </div>
  );
}

export const ComputerUseChapterRow = memo(ComputerUseChapterRowComponent);
