import {
  Fragment, memo, useCallback, useEffect, useState,
  type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode,
} from "react";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import {
  assertNever, durationToCompactString, formatDiffStatsText,
  type TimelineTitle, type TimelineTitleAction, type TimelineTitleDecoration, type TimelineTitleLink,
  type TimelineTitleSegment, type TimelineTitleSegmentAccent, type TimelineTitleTone,
} from "@cloudroom/thread-view";
import { PluginCompactIconMask } from "@/components/plugin/PluginIcon.js";
import { RouteAnchor } from "@/components/ui/app-route-anchor.js";
import { DiffStatsTally } from "@/components/ui/diff-stats-tally.js";
import {
  COLLAPSIBLE_HEADER_STATIC_TONE_CLASS, CollapsibleHeader, ExpandablePanel, getCollapsibleHeaderToneClass,
} from "@/components/ui/disclosure.js";
import { LiveDurationText, useTimelineReasoningExpansion } from "../primitives/status-widgets.js";

export type TimelineRowHorizontalPadding = "default" | "flush";
export type TimelineTitleActionResolver = (action: TimelineTitleAction) => (() => void) | null;
export type TimelineTitleLinkResolver = (link: TimelineTitleLink) => string | null;

export const TIMELINE_ROW_HEADER_CONTENT_CLASS_NAME = "min-w-0 max-w-full";
export const timelineRowHorizontalPaddingClassName = (p: TimelineRowHorizontalPadding): string => (p === "flush" ? "px-0" : "px-2");
export const timelineRowHeaderClassName = (p: TimelineRowHorizontalPadding): string =>
  cn(timelineRowHorizontalPaddingClassName(p), "flex w-full max-w-full justify-start py-0 leading-5");

export function TimelineLeadingIcon({
  icon, fallback, iconUrl, style, className,
}: {
  icon: IconName | undefined;
  fallback?: IconName;
  iconUrl: string | undefined;
  style: CSSProperties | undefined;
  className?: string;
}) {
  const tone = className ?? "text-muted-foreground";
  if (iconUrl !== undefined) return <PluginCompactIconMask url={iconUrl} className={cn("size-3.5", tone)} style={style} />;
  return icon ? <Icon name={icon} fallback={fallback} className={cn("size-3.5 shrink-0", tone)} style={style} aria-hidden /> : null;
}

export function TimelineStaticRowHeader({
  children, className, horizontalPadding = "default",
}: {
  children: ReactNode;
  className?: string;
  horizontalPadding?: TimelineRowHorizontalPadding;
}) {
  return (
    <div className={cn("w-full rounded-md text-muted-foreground", className)}>
      <CollapsibleHeader
        toneClassName={COLLAPSIBLE_HEADER_STATIC_TONE_CLASS}
        className={timelineRowHeaderClassName(horizontalPadding)}
        summaryClassName={TIMELINE_ROW_HEADER_CONTENT_CLASS_NAME}
        summaryContent={children}
      />
    </div>
  );
}

const ACCENT_MAP: Record<TimelineTitleSegmentAccent, string> = {
  muted: "text-muted-foreground",
  subtle: "text-subtle-foreground",
  file: "text-timeline-accent",
  warning: "text-warning-text",
};

function segmentToneClass(seg: TimelineTitleSegment, tone: TimelineTitleTone): string {
  if (seg.accent !== undefined) return seg.accent === "file" && seg.em ? `font-medium ${ACCENT_MAP.file}` : ACCENT_MAP[seg.accent];
  if (tone === "summary") return "text-subtle-foreground";
  return seg.em ? "font-medium text-foreground opacity-70" : "text-muted-foreground";
}

function StatusMonoTag({ text, danger }: { text: string; danger?: boolean }) {
  return (
    <span className={cn("ml-px font-mono text-xs font-normal leading-none text-subtle-foreground opacity-75", danger && "text-destructive-text")}>
      {text}
    </span>
  );
}

function TitleSegmentNode({ segment, tone, onClick, linkHref }: {
  segment: TimelineTitleSegment;
  tone: TimelineTitleTone;
  onClick: (() => void) | null;
  linkHref: string | null;
}) {
  const cls = cn(segment.truncate ? "min-w-0 truncate whitespace-pre" : "shrink-0 whitespace-pre", segmentToneClass(segment, tone));
  const label = <Shine active={segment.shimmer}>{segment.text}</Shine>;

  if (linkHref !== null) {
    return (
      <RouteAnchor
        href={linkHref}
        className={cn(cls, "cursor-pointer text-left underline underline-offset-2 focus-visible:outline-none")}
        onClick={(e: MouseEvent<HTMLAnchorElement>) => e.stopPropagation()}
        onKeyDown={(e: KeyboardEvent<HTMLAnchorElement>) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}
      >
        {label}
      </RouteAnchor>
    );
  }
  // The segment that can truncate is the file or thread the row names.
  if (segment.truncate && onClick) {
    return (
      <span
        role="link"
        tabIndex={0}
        className={cn(cls, "cursor-pointer text-left underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none")}
        onClick={(e: MouseEvent<HTMLSpanElement>) => { e.stopPropagation(); onClick(); }}
        onKeyDown={(e: KeyboardEvent<HTMLSpanElement>) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onClick(); }
        }}
      >
        {label}
      </span>
    );
  }
  return <span className={cls}>{label}</span>;
}

function TitleDecorationNode({ decoration, tone }: { decoration: TimelineTitleDecoration; tone: TimelineTitleTone }) {
  const plainTone = tone === "summary" ? "text-subtle-foreground" : "text-muted-foreground";
  const emTone = tone === "summary" ? "text-subtle-foreground" : "font-medium text-foreground opacity-70";
  switch (decoration.kind) {
    case "duration":
      return (
        <span className={cn("shrink-0 whitespace-pre tabular-nums", decoration.em ? emTone : plainTone)}>
          {decoration.completedAt !== null ? durationToCompactString(decoration.completedAt - decoration.startedAt) : <LiveDurationText startedAt={decoration.startedAt} />}
        </span>
      );
    case "status": {
      const dur = decoration.durationMs === null ? null : durationToCompactString(decoration.durationMs);
      return (
        <span className="inline-flex shrink-0 items-baseline gap-1 whitespace-pre text-subtle-foreground">
          {dur ? <span className="tabular-nums">{dur}</span> : null}
          <StatusMonoTag text={decoration.status} danger={decoration.status === "error" && decoration.emphasis} />
        </span>
      );
    }
    case "summary-status": {
      const notes = [
        ...(decoration.errorCount > 0 ? [`${decoration.errorCount} ${decoration.errorCount === 1 ? "error" : "errors"}`] : []),
        ...(decoration.interruptedCount > 0 ? [`${decoration.interruptedCount} interrupted`] : []),
      ];
      return notes.length ? <span className="shrink-0 whitespace-pre"><StatusMonoTag text={notes.join(", ")} /></span> : null;
    }
    case "diff-stats": {
      if (tone === "summary") {
        const text = formatDiffStatsText({ added: decoration.added, removed: decoration.removed, hideZero: true });
        return text ? <span className={cn("shrink-0 whitespace-pre", plainTone)}>{text}</span> : null;
      }
      return <DiffStatsTally insertions={decoration.added} deletions={decoration.removed} hideZero className="shrink-0" />;
    }
    case "badge":
      return (
        <span className="inline-flex shrink-0 items-center" title={decoration.hint}>
          <Icon name={decoration.glyph} className={cn("size-3.5", decoration.tone === "destructive" ? "text-destructive-text" : "text-muted-foreground")} aria-label={decoration.hint} />
        </span>
      );
    default:
      return assertNever(decoration);
  }
}

export function TimelineTitleView({
  title, onTitleAction, resolveSegmentLinkHref,
}: {
  title: TimelineTitle;
  onTitleAction?: TimelineTitleActionResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
}) {
  const actionClick = title.action && onTitleAction ? onTitleAction(title.action) : null;
  return (
    <span className="inline-flex min-w-0 max-w-full items-baseline gap-1 overflow-hidden whitespace-nowrap text-sm leading-5" title={title.plain}>
      {title.segments.map((seg, i) => (
        <Fragment key={`s-${i}`}>
          {i > 0 ? " " : null}
          <TitleSegmentNode
            segment={seg} tone={title.tone} onClick={actionClick}
            linkHref={seg.link && resolveSegmentLinkHref ? resolveSegmentLinkHref(seg.link) : null}
          />
        </Fragment>
      ))}
      {title.decorations.map((dec, i) => (
        <Fragment key={`d-${i}`}> <TitleDecorationNode decoration={dec} tone={title.tone} /></Fragment>
      ))}
    </span>
  );
}

export interface ExpandableTimelineRowProps {
  reasoningExpansionKey?: string;
  autoExpanded?: boolean;
  forceExpanded?: boolean;
  terminalAutoExpanded?: boolean;
  renderBody: () => ReactNode;
  title: TimelineTitle;
  titleContent?: ReactNode;
  collapsedPreview?: ReactNode;
  /** Follows the title while the row is closed. */
  collapsedHint?: ReactNode;
  expandable?: boolean;
  horizontalPadding?: TimelineRowHorizontalPadding;
  leadingIcon?: IconName;
  leadingIconFallback?: IconName;
  leadingIconUrl?: string;
  leadingIconStyle?: CSSProperties;
  leadingIconClassName?: string;
  headerClassName?: string;
  summaryClassName?: string;
  onTitleAction?: TimelineTitleActionResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
}

export const ExpandableTimelineRow = memo(function ExpandableTimelineRowImpl({
  autoExpanded = false, collapsedPreview, collapsedHint, expandable = true, forceExpanded = false, headerClassName,
  horizontalPadding = "default", leadingIcon, leadingIconFallback, leadingIconUrl, leadingIconStyle,
  leadingIconClassName, onTitleAction, renderBody, reasoningExpansionKey, resolveSegmentLinkHref,
  summaryClassName, terminalAutoExpanded = false, title, titleContent,
}: ExpandableTimelineRowProps) {
  const [userOverride, setUserOverride] = useTimelineReasoningExpansion(reasoningExpansionKey);
  const [latchedTerminal, setLatchedTerminal] = useState(terminalAutoExpanded);
  const [previewHot, setPreviewHot] = useState(false);

  useEffect(() => { if (terminalAutoExpanded) setLatchedTerminal(true); }, [terminalAutoExpanded]);
  const expanded = expandable && (forceExpanded || (userOverride ?? (autoExpanded || terminalAutoExpanded || latchedTerminal)));
  useEffect(() => { if (expanded) setPreviewHot(false); }, [expanded]);

  const padClass = timelineRowHorizontalPaddingClassName(horizontalPadding);
  const toggle = useCallback(() => setUserOverride(!expanded), [expanded, setUserOverride]);
  const onPreviewClick = useCallback((e: MouseEvent<HTMLDivElement>) => {
    if (e.target instanceof Element && e.target !== e.currentTarget && e.target.closest("a,button,input,select,textarea")) return;
    toggle();
  }, [toggle]);
  const onPreviewKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggle(); }
  }, [toggle]);
  const onPreviewBlur = useCallback((e: FocusEvent<HTMLDivElement>) => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setPreviewHot(false);
  }, []);

  const toneClass = !expandable
    ? COLLAPSIBLE_HEADER_STATIC_TONE_CLASS
    : title.tone === "summary"
      ? "text-subtle-foreground transition-colors hover:text-muted-foreground focus-visible:text-muted-foreground"
      : getCollapsibleHeaderToneClass(expanded);

  const hint = expanded ? null : collapsedHint;
  const titleView = titleContent ?? <TimelineTitleView title={title} onTitleAction={onTitleAction} resolveSegmentLinkHref={resolveSegmentLinkHref} />;

  return (
    <ExpandablePanel
      isExpanded={expanded}
      onToggle={expandable ? toggle : undefined}
      headerToneClass={toneClass}
      collapsedContent={
        collapsedPreview ? (
          <div
            className={cn(padClass, "pb-1 pt-0.5", expandable && "cursor-pointer focus-visible:outline-none")}
            role={expandable ? "button" : undefined}
            tabIndex={expandable ? 0 : undefined}
            aria-expanded={expandable ? expanded : undefined}
            onClick={expandable ? onPreviewClick : undefined}
            onMouseEnter={expandable ? () => setPreviewHot(true) : undefined}
            onMouseLeave={expandable ? () => setPreviewHot(false) : undefined}
            onFocus={expandable ? () => setPreviewHot(true) : undefined}
            onBlur={expandable ? onPreviewBlur : undefined}
            onKeyDown={expandable ? onPreviewKeyDown : undefined}
          >
            {collapsedPreview}
          </div>
        ) : null
      }
      summaryContent={
        <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", summaryClassName)}>
          <TimelineLeadingIcon icon={leadingIcon} fallback={leadingIconFallback} iconUrl={leadingIconUrl} style={leadingIconStyle} className={leadingIconClassName} />
          {hint ? <span className="inline-flex shrink-0">{titleView}</span> : titleView}
          {hint}
        </span>
      }
      summaryContentClassName={TIMELINE_ROW_HEADER_CONTENT_CLASS_NAME}
      forceHeaderChevronVisible={expandable && !expanded && previewHot}
      className="w-full"
      headerClassName={cn(timelineRowHeaderClassName(horizontalPadding), headerClassName)}
      contentClassName={cn(padClass, "pb-1 pt-0.5")}
      renderBody={renderBody}
    />
  );
});
