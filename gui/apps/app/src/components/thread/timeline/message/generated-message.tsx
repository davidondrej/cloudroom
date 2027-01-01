import { memo, useCallback, useMemo, useRef, type ComponentProps, type CSSProperties } from "react";
import {
  boundedMarkdownPreview, closeUnterminatedMarkdownCodeSpan, computeMutedPrefixLength,
  endsInsideExactRawThreadIdCodeSpan, GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP,
  getThreadRoutePath, turnRequestLabel,
} from "@cloudroom/client-core";
import type { PromptTextMention, SystemMessageKind, SystemMessageSubject, ThreadOriginKind } from "@cloudroom/domain";
import type { TimelineUserConversationRow } from "@cloudroom/server-contract";
import type { IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { TimelineTitle, TimelineTitleSegment } from "@cloudroom/thread-view";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { useLiveThreadName, useThreadTitleDisplayText } from "@/components/thread/ThreadTitleMentions.js";
import { RouteAnchor } from "@/components/ui/app-route-anchor.js";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing.js";
import { buildMarkdownMessageLinkRouting } from "@/components/ui/markdown-message-link-routing";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import { ChildLoginFix, childLoginFailure } from "../ChildLoginFix.js";
import { NESTED_TIMELINE_GROUP_LINE_CLASS_NAME } from "../model/display-helpers.js";
import type { ThreadTimelineLinkHandler, ThreadTimelineLocalFileLinkHandler } from "../model/timeline-contracts.js";
import { TurnRequestLabel } from "../primitives/status-widgets.js";
import { ConversationAttachments, type ConversationAttachmentItems } from "../prose/attachments.js";
import { clipMentionTextToVisibleRange, PromptMentionPill, shiftMentionsToTextRange } from "../prose/mentions.js";
import { useOverflowMeasurement } from "../prose/overflow.js";
import { ExpandableTimelineRow, type TimelineTitleActionResolver, type TimelineTitleLinkResolver } from "../work/row-chrome.js";

type SourceKind = "agent" | "system";

const CHILD_NOTICE_RE = /^\[Cloudroom\] Child thread .* (completed:|was interrupted\.|failed or its outcome is uncertain\.)/;
const MULTI_CHILD_RE = new RegExp(CHILD_NOTICE_RE, "m");

const SYSTEM_ICONS: Record<SystemMessageKind, IconName> = {
  "ownership-assigned": "UserRoundPlus",
  "ownership-removed": "UserRound",
  "child-needs-attention": "AlertTriangle",
  "child-completed": "CircleCheck",
  "child-failed": "CircleX",
  "child-interrupted": "AlertCircle",
  "child-outcome-batch": "ListTodo",
  unlabeled: "Info",
};

const SYSTEM_TINTS: Partial<Record<SystemMessageKind, CSSProperties>> = {
  "child-completed": { color: "var(--success)" },
  "child-failed": { color: "var(--destructive)" },
  "child-interrupted": { color: "var(--warning)" },
  "child-needs-attention": { color: "var(--warning)" },
};

const INLINE_PREVIEW_CLASS = cn(
  "[&_p]:!m-0 [&_p]:inline [&_ul]:!m-0 [&_ol]:!m-0 [&_ul]:!pl-0 [&_ol]:!pl-0 [&_li]:!m-0 [&_li]:inline",
  "[&_h1]:!m-0 [&_h2]:!m-0 [&_h3]:!m-0 [&_h4]:!m-0 [&_h1]:inline [&_h2]:inline [&_h3]:inline [&_h4]:inline",
  "[&_h1]:!text-sm [&_h2]:!text-sm [&_h3]:!text-sm [&_h4]:!text-sm",
  "[&_pre]:!m-0 [&_pre]:!inline [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:!border-0",
  "[&_blockquote]:!m-0 [&_blockquote]:inline [&_blockquote]:!border-0 [&_blockquote]:!pl-0",
);

function singleChildNoticeSpan(text: string): [number, number] | null {
  const m = CHILD_NOTICE_RE.exec(text);
  if (!m) return null;
  const end = m[0].length;
  // Several children's reports in one message: the title names none of them, so the body keeps every header.
  if (MULTI_CHILD_RE.test(text.slice(end))) return null;
  if (m[1] === "completed:") return [end, text.length];
  const cause = text.indexOf(" Cause: ", end);
  const stop = cause === -1 ? -1 : text.indexOf(" Its turn did not finish", cause);
  // A refused start ends with "It did not start.": keep it, it tells the reader why.
  if (cause !== -1 && stop === -1 && text.endsWith(" It did not start.")) return [cause + 8, text.length];
  return stop === -1 ? [text.length, text.length] : [cause + 8, stop];
}

export function generatedConversationBodySlice({ initiator, text }: {
  initiator: TimelineUserConversationRow["initiator"];
  text: string;
}): { startOffset: number; text: string } {
  if (initiator === "system") {
    const span = singleChildNoticeSpan(text);
    if (span) {
      const body = text.slice(span[0], span[1]);
      return { startOffset: span[0] + body.length - body.trimStart().length, text: body.trim() };
    }
  }
  const muted = computeMutedPrefixLength(initiator, text);
  if (muted <= 0) return { startOffset: 0, text };
  const rest = text.slice(muted);
  const trim = rest.length - rest.trimStart().length;
  return { startOffset: muted + trim, text: rest.slice(trim) };
}

export function generatedConversationCollapsedPreview(text: string) {
  const sample = text.slice(0, GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP + 1);
  const nl = /\r\n|\r|\n/u.exec(sample);
  if (nl) {
    const head = sample.slice(0, nl.index);
    return { hasAdditionalBodyLines: true, parseAsMarkdown: !endsInsideExactRawThreadIdCodeSpan(head), text: head, wasCapped: false };
  }
  return { hasAdditionalBodyLines: false, ...boundedMarkdownPreview(text, GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP) };
}

function seg(text: string, opts: { em?: boolean; truncate?: boolean; link?: TimelineTitleSegment["link"] | null } = {}): TimelineTitleSegment {
  return { text, em: opts.em ?? false, shimmer: false, truncate: opts.truncate ?? false, ...(opts.link ? { link: opts.link } : {}) };
}

const FALLBACK_TITLE = [seg("System Message", { truncate: true })];

export function generatedConversationTitle({
  loginFailure = false, originKind, sourceKind, sourceName, sourceThreadId, sourceIsPluginSideChat, systemMessageKind, systemMessageSubject,
}: {
  /** A child that failed on its harness login reads "needs sign-in", not "failed". */
  loginFailure?: boolean;
  originKind: ThreadOriginKind | null;
  sourceKind: SourceKind;
  sourceName: string;
  sourceThreadId: string | null;
  sourceIsPluginSideChat: boolean;
  systemMessageKind: SystemMessageKind;
  systemMessageSubject: SystemMessageSubject | null;
}): TimelineTitle {
  const sideChatAction = sourceIsPluginSideChat && sourceThreadId ? ({ kind: "open-plugin-side-chat", threadId: sourceThreadId } as const) : null;
  let segments: TimelineTitleSegment[];
  if (sourceKind === "agent") {
    segments = [
      seg(sourceIsPluginSideChat ? "Replying to" : originKind === "fork" ? "Forked from" : "Message from"),
      seg(sourceName, { em: true, truncate: true, link: sourceThreadId && !sideChatAction ? { kind: "thread", threadId: sourceThreadId } : null }),
    ];
  } else if (systemMessageKind === "child-outcome-batch") {
    segments = systemMessageSubject?.kind === "thread-batch" ? [seg(`${systemMessageSubject.count} threads updated`)] : FALLBACK_TITLE;
  } else {
    const verbs: Partial<Record<SystemMessageKind, string>> = {
      "ownership-assigned": "assigned to you",
      "ownership-removed": "unassigned",
      "child-needs-attention": "needs attention",
      "child-completed": "finished",
      "child-failed": loginFailure ? "needs sign-in" : "failed",
      "child-interrupted": "was interrupted",
    };
    const verb = verbs[systemMessageKind];
    segments = verb && systemMessageSubject?.kind === "thread"
      ? [seg(systemMessageSubject.threadName, { em: true, truncate: true, link: { kind: "thread", threadId: systemMessageSubject.threadId } }), seg(verb)]
      : FALLBACK_TITLE;
  }
  return { action: sideChatAction, decorations: [], plain: segments.map((s) => s.plainText ?? s.text).join(" "), segments, tone: "default" };
}

const threadHref = (threadId: string, projectId: string | null, resolve?: TimelineTitleLinkResolver) =>
  projectId !== null ? getThreadRoutePath({ projectId, threadId }) : (resolve?.({ kind: "thread", threadId }) ?? null);

function AgentSourceHeader({ onTitleAction, resolveSegmentLinkHref, sourceIsPluginSideChat, sourceName, sourceProjectId, sourceThreadId, title }: {
  onTitleAction?: TimelineTitleActionResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  sourceIsPluginSideChat: boolean;
  sourceName: string;
  sourceProjectId: string | null;
  sourceThreadId: string | null;
  title: TimelineTitle;
}) {
  const displayName = useLiveThreadName(sourceIsPluginSideChat ? null : sourceThreadId, sourceName);
  const activate = title.action && onTitleAction ? onTitleAction(title.action) : null;
  const href = sourceThreadId && !sourceIsPluginSideChat ? threadHref(sourceThreadId, sourceProjectId, resolveSegmentLinkHref) : null;
  const lead = title.segments[0]?.text ?? "Message from";

  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 overflow-hidden whitespace-nowrap text-sm leading-5" title={`${lead} ${displayName}`}>
      <span className="shrink-0 whitespace-pre text-muted-foreground">{lead}</span>{" "}
      {sourceThreadId === null ? (
        <span className="min-w-0 truncate font-medium text-foreground opacity-70">{displayName}</span>
      ) : (
        <PromptMentionPill
          resource={{ kind: "thread", threadId: sourceThreadId, ...(sourceProjectId === null ? {} : { projectId: sourceProjectId }), label: displayName }}
          serializedText={`@thread:${sourceThreadId}`}
          linkHref={href ?? undefined}
          onActivate={activate ?? undefined}
        />
      )}
    </span>
  );
}

/**
 * A message a plugin's own thread sent (the Director): one row with its name, then the message.
 * The name opens that thread. The plugin gives the row its icon and color through `data-plugin-sender`.
 */
export function PluginSenderMessage({ linkRouting, mentions, pluginId, resolveMentionLink, resolveSegmentLinkHref, sourceName, sourceProjectId, sourceThreadId, text }: {
  linkRouting?: MarkdownLinkRouting;
  mentions: readonly PromptTextMention[];
  pluginId: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  sourceName: string;
  sourceProjectId: string | null;
  sourceThreadId: string;
  text: string;
}) {
  const name = useThreadTitleDisplayText(sourceName);
  const href = threadHref(sourceThreadId, sourceProjectId, resolveSegmentLinkHref);
  const cls = "shrink-0 text-[12.5px] font-semibold text-muted-foreground no-underline";
  return (
    <div className="w-full py-1">
      <div data-plugin-sender={pluginId} className="flex items-baseline gap-2 rounded-md py-2 pl-2.5 pr-3 text-sm leading-relaxed text-foreground">
        {href === null ? <span data-plugin-sender-name="" className={cls}>{name}</span> : <RouteAnchor data-plugin-sender-name="" className={cn(cls, "hover:underline")} href={href}>{name}</RouteAnchor>}
        <div className="min-w-0 flex-1">
          <MarkdownPreview
            content={text} imagePolicy="alt-text" linkRouting={linkRouting}
            promptMentions={{ mentions, resolveLinkHref: resolveSegmentLinkHref, resolveMentionLink }}
            threadMentions={{ mentions, preserveSoftBreaks: true, resolveLinkHref: resolveSegmentLinkHref }}
          />
        </div>
      </div>
    </div>
  );
}

const GeneratedMessageRow = memo(function GeneratedMessageRow(props: {
  attachmentItems: ConversationAttachmentItems;
  originKind: ThreadOriginKind | null;
  mentions: readonly PromptTextMention[];
  onOpenLink?: ThreadTimelineLinkHandler;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  projectId?: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  onTitleAction?: TimelineTitleActionResolver;
  sourceKind: SourceKind;
  sourceName: string;
  sourceProjectId: string | null;
  sourceThreadId: string | null;
  sourceIsPluginSideChat: boolean;
  systemMessageKind: SystemMessageKind;
  systemMessageSubject: SystemMessageSubject | null;
  text: string;
  threadId?: string;
  turnRequest: TimelineUserConversationRow["turnRequest"];
  workspaceRootPath?: string;
}) {
  const {
    attachmentItems, originKind, mentions, onOpenLink, onOpenLocalFileLink, projectId,
    resolveMentionLink, resolveSegmentLinkHref, onTitleAction, sourceKind, sourceName,
    sourceProjectId, sourceThreadId, sourceIsPluginSideChat, systemMessageKind, systemMessageSubject,
    text, threadId, turnRequest, workspaceRootPath,
  } = props;

  const leadingWs = text.length - text.trimStart().length;
  const bodyText = text.trim();
  const bodyMentions = useMemo(
    () => shiftMentionsToTextRange({ mentions, rangeStart: leadingWs, rangeEnd: leadingWs + bodyText.length }),
    [bodyText.length, leadingWs, mentions],
  );
  const requestLabel = turnRequestLabel(turnRequest);
  const child = systemMessageSubject?.kind === "thread" ? systemMessageSubject : null;
  const loginErr = useMemo(() => (sourceKind === "system" && systemMessageKind === "child-failed" ? childLoginFailure(bodyText) : null), [bodyText, sourceKind, systemMessageKind]);
  const loginCard = useMemo(
    () => (loginErr ? <ChildLoginFix failure={loginErr} childThreadId={child?.threadId ?? null} childTitle={child?.threadName ?? null} parentThreadId={threadId} /> : null),
    [child?.threadId, child?.threadName, loginErr, threadId],
  );
  const linkRouting = useMemo<MarkdownLinkRouting | undefined>(
    () => buildMarkdownMessageLinkRouting({ onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath }),
    [onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath],
  );
  const title = useMemo(
    () => generatedConversationTitle({ loginFailure: loginErr !== null, originKind, sourceKind, sourceName, sourceThreadId, sourceIsPluginSideChat, systemMessageKind, systemMessageSubject }),
    [loginErr, originKind, sourceIsPluginSideChat, sourceKind, sourceName, sourceThreadId, systemMessageKind, systemMessageSubject],
  );

  const titleOnly = sourceKind === "system" && (systemMessageKind === "ownership-assigned" || systemMessageKind === "ownership-removed");
  const preview = generatedConversationCollapsedPreview(bodyText);
  const previewRef = useRef<HTMLElement | null>(null);
  const bindPreviewRef = useCallback((el: HTMLElement | null) => { previewRef.current = el; }, []);
  const overflow = useOverflowMeasurement({ elementRef: previewRef, enabled: !titleOnly && bodyText.length > 0, measurementKey: bodyText });
  const expandable = !titleOnly && (loginCard !== null || attachmentItems.filePaths.length > 0 || attachmentItems.imageItems.length > 0 || requestLabel !== null || preview.hasAdditionalBodyLines || preview.wasCapped || overflow === "overflowing");

  const clipped = clipMentionTextToVisibleRange({ mentions: bodyMentions, rangeStart: 0, text: preview.text });
  const previewMd = preview.wasCapped || preview.hasAdditionalBodyLines ? closeUnterminatedMarkdownCodeSpan(clipped.text) : clipped.text;
  const imagePolicy = sourceKind === "agent" && !sourceIsPluginSideChat ? "alt-text" : "render";

  const collapsedPreview = loginCard ? (
    <div className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}>{loginCard}</div>
  ) : !titleOnly && clipped.text ? (
    <div className={`${NESTED_TIMELINE_GROUP_LINE_CLASS_NAME} min-w-0 max-w-full`}>
      <div className="flex min-w-0 items-baseline truncate pl-2 text-sm leading-relaxed text-foreground">
        <div ref={bindPreviewRef} className="min-w-0 truncate">
          {preview.parseAsMarkdown ? (
            <MarkdownPreview
              content={previewMd} imagePolicy={imagePolicy} linkRouting={linkRouting} className={INLINE_PREVIEW_CLASS}
              promptMentions={{ mentions: clipped.mentions, resolveLinkHref: resolveSegmentLinkHref, resolveMentionLink }}
              threadMentions={{ mentions: clipped.mentions, preserveSoftBreaks: true, resolveLinkHref: resolveSegmentLinkHref }}
            />
          ) : <span>{clipped.text}</span>}
        </div>
        {expandable ? <span className={cn("shrink-0 text-muted-foreground", overflow === "overflowing" && "invisible")}>...</span> : null}
      </div>
    </div>
  ) : null;

  const renderBody = useCallback(
    () => (
      <div className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}>
        {loginCard}
        <div className={cn("pl-2 text-sm leading-relaxed text-foreground", loginCard && "mt-2 text-muted-foreground")}>
          {bodyText ? (
            <MarkdownPreview
              content={bodyText} imagePolicy={imagePolicy} linkRouting={linkRouting}
              promptMentions={{ mentions: bodyMentions, resolveLinkHref: resolveSegmentLinkHref, resolveMentionLink }}
              threadMentions={{ mentions: bodyMentions, preserveSoftBreaks: true, resolveLinkHref: resolveSegmentLinkHref }}
            />
          ) : (
            <p className="text-muted-foreground">{sourceKind === "agent" ? "Sent an agent message" : "Sent a Cloudroom system message"}</p>
          )}
          <ConversationAttachments align="start" filePaths={attachmentItems.filePaths} imageItems={attachmentItems.imageItems} onOpenLocalFileLink={onOpenLocalFileLink} projectId={projectId} />
          {requestLabel ? <div className="mt-1 flex items-center justify-start gap-2"><TurnRequestLabel turnRequest={turnRequest} /></div> : null}
        </div>
      </div>
    ),
    [attachmentItems.filePaths, attachmentItems.imageItems, bodyMentions, bodyText, imagePolicy, linkRouting, loginCard, onOpenLocalFileLink, projectId, requestLabel, resolveMentionLink, resolveSegmentLinkHref, sourceKind, turnRequest],
  );

  return (
    <ExpandableTimelineRow
      title={title}
      titleContent={
        sourceKind === "agent" ? (
          <AgentSourceHeader
            onTitleAction={onTitleAction} resolveSegmentLinkHref={resolveSegmentLinkHref} sourceIsPluginSideChat={sourceIsPluginSideChat}
            sourceName={sourceName} sourceProjectId={sourceProjectId} sourceThreadId={sourceThreadId} title={title}
          />
        ) : undefined
      }
      collapsedPreview={collapsedPreview}
      expandable={expandable}
      leadingIcon={loginCard ? "Lock" : originKind === "fork" ? "Fork" : sourceKind === "agent" ? "MessageSquare" : SYSTEM_ICONS[systemMessageKind]}
      leadingIconStyle={loginCard ? { color: "var(--warning)" } : sourceKind === "system" ? SYSTEM_TINTS[systemMessageKind] : undefined}
      resolveSegmentLinkHref={resolveSegmentLinkHref}
      onTitleAction={onTitleAction}
      renderBody={renderBody}
    />
  );
});

type GeneratedMessageProps = ComponentProps<typeof GeneratedMessageRow>;

function ThreadNotice({ child, ...props }: GeneratedMessageProps & { child: Extract<SystemMessageSubject, { kind: "thread" }> }) {
  const threadName = useLiveThreadName(child.threadId, child.threadName);
  const systemMessageSubject = useMemo(() => ({ ...child, threadName }), [child, threadName]);
  return <GeneratedMessageRow {...props} systemMessageSubject={systemMessageSubject} />;
}

/** Only notices about a thread look its name up, so a rename doesn't redraw every agent message. */
export function GeneratedConversationMessage(props: GeneratedMessageProps) {
  const child = props.systemMessageSubject?.kind === "thread" ? props.systemMessageSubject : null;
  return child ? <ThreadNotice {...props} child={child} /> : <GeneratedMessageRow {...props} />;
}
