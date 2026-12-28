import {
  memo,
  useCallback,
  useMemo,
  useRef,
  type CSSProperties,
} from "react";
import type { TimelineUserConversationRow } from "@cloudroom/server-contract";
import type {
  PromptTextMention,
  SystemMessageKind,
  SystemMessageSubject,
  ThreadOriginKind,
} from "@cloudroom/domain";
import type { TimelineTitle, TimelineTitleSegment } from "@cloudroom/thread-view";
import { type IconName } from "@cloudroom/shared-ui/icon";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing.js";
import { buildMarkdownMessageLinkRouting } from "@/components/ui/markdown-message-link-routing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import {
  ConversationAttachments,
  type ConversationAttachmentItems,
} from "./ConversationAttachments.js";
import {
  computeMutedPrefixLength,
  getThreadRoutePath,
} from "@cloudroom/client-core";
import {
  clipMentionTextToVisibleRange,
  shiftMentionsToTextRange,
} from "./ConversationMessageMentions.js";
import { ExpandableTimelineRow } from "./ExpandableTimelineRow.js";
import { NESTED_TIMELINE_GROUP_LINE_CLASS_NAME } from "./timeline-nested-group-line.js";
import type {
  TimelineTitleActionResolver,
  TimelineTitleLinkResolver,
} from "./TimelineTitleView.js";
import type {
  ThreadTimelineLinkHandler,
  ThreadTimelineLocalFileLinkHandler,
} from "./types.js";
import { turnRequestLabel } from "@cloudroom/client-core";
import { TurnRequestLabel } from "./TurnRequestLabel.js";
import { useOverflowMeasurement } from "./conversation-message-overflow.js";
import { PromptMentionPill } from "./ConversationMessageMentions.js";
import { RouteAnchor } from "@/components/ui/app-route-anchor.js";
import { useThreadTitleDisplayText } from "@/components/thread/ThreadTitleMentions.js";
import { ChildLoginFix, childLoginFailure } from "./ChildLoginFix.js";
import {
  boundedMarkdownPreview,
  closeUnterminatedMarkdownCodeSpan,
  endsInsideExactRawThreadIdCodeSpan,
  GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP,
} from "@cloudroom/client-core";

interface GeneratedConversationMessageProps {
  attachmentItems: ConversationAttachmentItems;
  originKind: ThreadOriginKind | null;
  mentions: readonly PromptTextMention[];
  onOpenLink?: ThreadTimelineLinkHandler;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  projectId?: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  onTitleAction?: TimelineTitleActionResolver;
  sourceKind: GeneratedConversationSourceKind;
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
}

type GeneratedConversationSourceKind = "agent" | "system";

interface GeneratedConversationBodyTextArgs {
  initiator: TimelineUserConversationRow["initiator"];
  text: string;
}

interface GeneratedConversationBodySlice {
  startOffset: number;
  text: string;
}

interface GeneratedConversationCollapsedPreview {
  hasAdditionalBodyLines: boolean;
  parseAsMarkdown: boolean;
  text: string;
  wasCapped: boolean;
}

interface TimelineTitleSegmentArgs {
  em: boolean;
  link: TimelineTitleSegment["link"] | null;
  shimmer: boolean;
  text: string;
  truncate: boolean;
}

interface GeneratedConversationTitleArgs {
  /** A child that failed on its harness login reads "needs sign-in", not "failed". */
  loginFailure?: boolean;
  originKind: ThreadOriginKind | null;
  sourceKind: GeneratedConversationSourceKind;
  sourceName: string;
  sourceThreadId: string | null;
  sourceIsPluginSideChat: boolean;
  systemMessageKind: SystemMessageKind;
  systemMessageSubject: SystemMessageSubject | null;
}

const CLOUD_CHILD_NOTICE_HEADER =
  /^\[Cloudroom\] Child thread .* (completed:|was interrupted\.|failed or its outcome is uncertain\.)/;

function cloudChildNoticeRange(text: string): [number, number] | null {
  const header = CLOUD_CHILD_NOTICE_HEADER.exec(text);
  if (header === null) {
    return null;
  }
  const end = header[0].length;
  // Several children's reports in one message: the title names none of them, so the body keeps every header.
  if (new RegExp(CLOUD_CHILD_NOTICE_HEADER, "m").test(text.slice(end))) {
    return null;
  }
  if (header[1] === "completed:") {
    return [end, text.length];
  }
  const cause = text.indexOf(" Cause: ", end);
  const stop = cause === -1 ? -1 : text.indexOf(" Its turn did not finish", cause);
  // A refused start ends with "It did not start.": keep it, it tells the reader why.
  if (cause !== -1 && stop === -1 && text.endsWith(" It did not start.")) return [cause + 8, text.length];
  return stop === -1 ? [text.length, text.length] : [cause + 8, stop];
}

export function generatedConversationBodySlice({
  initiator,
  text,
}: GeneratedConversationBodyTextArgs): GeneratedConversationBodySlice {
  const childNotice =
    initiator === "system" ? cloudChildNoticeRange(text) : null;
  if (childNotice !== null) {
    const body = text.slice(...childNotice);
    return {
      startOffset: childNotice[0] + body.length - body.trimStart().length,
      text: body.trim(),
    };
  }
  const prefixLength = computeMutedPrefixLength(initiator, text);
  if (prefixLength <= 0) {
    return { startOffset: 0, text };
  }

  const textAfterPrefix = text.slice(prefixLength);
  const trimStartLength =
    textAfterPrefix.length - textAfterPrefix.trimStart().length;
  return {
    startOffset: prefixLength + trimStartLength,
    text: textAfterPrefix.slice(trimStartLength),
  };
}

export function generatedConversationCollapsedPreview(
  text: string,
): GeneratedConversationCollapsedPreview {
  const previewWindow = text.slice(
    0,
    GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP + 1,
  );
  const lineBreakMatch = /\r\n|\r|\n/u.exec(previewWindow);
  if (lineBreakMatch !== null) {
    const text = previewWindow.slice(0, lineBreakMatch.index);
    return {
      hasAdditionalBodyLines: true,
      parseAsMarkdown: !endsInsideExactRawThreadIdCodeSpan(text),
      text,
      wasCapped: false,
    };
  }

  const bounded = boundedMarkdownPreview(
    text,
    GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP,
  );
  return {
    hasAdditionalBodyLines: false,
    ...bounded,
  };
}

function timelineTitleSegment({
  em,
  link,
  shimmer,
  text,
  truncate,
}: TimelineTitleSegmentArgs): TimelineTitleSegment {
  const segment: TimelineTitleSegment = {
    em,
    shimmer,
    text,
    truncate,
  };
  if (link !== null) {
    segment.link = link;
  }
  return segment;
}

function verbSegment(text: string): TimelineTitleSegment {
  return timelineTitleSegment({
    em: false,
    link: null,
    shimmer: false,
    text,
    truncate: false,
  });
}

function subjectSegment(
  text: string,
  threadId: string | null,
): TimelineTitleSegment {
  return timelineTitleSegment({
    em: true,
    link: threadId === null ? null : { kind: "thread", threadId },
    shimmer: false,
    text,
    truncate: true,
  });
}

const SYSTEM_MESSAGE_FALLBACK_SEGMENTS: TimelineTitleSegment[] = [
  timelineTitleSegment({
    em: false,
    link: null,
    shimmer: false,
    text: "System Message",
    truncate: true,
  }),
];

function threadSubjectTitleSegments(
  subject: SystemMessageSubject | null,
  verb: string,
): TimelineTitleSegment[] {
  if (subject === null || subject.kind !== "thread") {
    return SYSTEM_MESSAGE_FALLBACK_SEGMENTS;
  }
  return [
    subjectSegment(subject.threadName, subject.threadId),
    verbSegment(verb),
  ];
}

function systemMessageTitleSegments(
  systemMessageKind: SystemMessageKind,
  subject: SystemMessageSubject | null,
  loginFailure: boolean,
): TimelineTitleSegment[] {
  switch (systemMessageKind) {
    case "ownership-assigned":
      return threadSubjectTitleSegments(subject, "assigned to you");
    case "ownership-removed":
      return threadSubjectTitleSegments(subject, "unassigned");
    case "child-needs-attention":
      return threadSubjectTitleSegments(subject, "needs attention");
    case "child-completed":
      return threadSubjectTitleSegments(subject, "finished");
    case "child-failed":
      return threadSubjectTitleSegments(
        subject,
        loginFailure ? "needs sign-in" : "failed",
      );
    case "child-interrupted":
      return threadSubjectTitleSegments(subject, "was interrupted");
    case "child-outcome-batch":
      return subject !== null && subject.kind === "thread-batch"
        ? [verbSegment(`${subject.count} threads updated`)]
        : SYSTEM_MESSAGE_FALLBACK_SEGMENTS;
    case "unlabeled":
      return SYSTEM_MESSAGE_FALLBACK_SEGMENTS;
  }
}

export function generatedConversationTitle({
  loginFailure = false,
  originKind,
  sourceKind,
  sourceName,
  sourceThreadId,
  sourceIsPluginSideChat,
  systemMessageKind,
  systemMessageSubject,
}: GeneratedConversationTitleArgs): TimelineTitle {
  const agentLeadIn = sourceIsPluginSideChat
    ? "Replying to"
    : originKind === "fork"
      ? "Forked from"
      : "Message from";
  const sideChatAction =
    sourceIsPluginSideChat && sourceThreadId !== null
      ? ({ kind: "open-plugin-side-chat", threadId: sourceThreadId } as const)
      : null;
  const sourceLink =
    sourceThreadId === null || sideChatAction !== null
      ? null
      : ({ kind: "thread", threadId: sourceThreadId } as const);
  const segments: TimelineTitleSegment[] =
    sourceKind === "agent"
      ? [
          timelineTitleSegment({
            em: false,
            link: null,
            shimmer: false,
            text: agentLeadIn,
            truncate: false,
          }),
          timelineTitleSegment({
            em: true,
            link: sourceLink,
            shimmer: false,
            text: sourceName,
            truncate: true,
          }),
        ]
      : systemMessageTitleSegments(
          systemMessageKind,
          systemMessageSubject,
          loginFailure,
        );

  return {
    action: sideChatAction,
    decorations: [],
    plain: segments
      .map((segment) => segment.plainText ?? segment.text)
      .join(" "),
    segments,
    tone: "default",
  };
}

function generatedConversationEmptyText(
  sourceKind: GeneratedConversationSourceKind,
): string {
  switch (sourceKind) {
    case "agent":
      return "Sent an agent message";
    case "system":
      return "Sent a Cloudroom system message";
  }
}

function systemMessageIconName(systemMessageKind: SystemMessageKind): IconName {
  switch (systemMessageKind) {
    case "ownership-assigned":
      return "UserRoundPlus";
    case "ownership-removed":
      return "UserRound";
    case "child-needs-attention":
      return "AlertTriangle";
    case "child-completed":
      return "CircleCheck";
    case "child-failed":
      return "CircleX";
    case "child-interrupted":
      return "AlertCircle";
    case "child-outcome-batch":
      return "ListTodo";
    case "unlabeled":
      return "Info";
  }
}

function systemMessageIconStyle(
  systemMessageKind: SystemMessageKind,
): CSSProperties | undefined {
  switch (systemMessageKind) {
    case "child-completed":
      return { color: "var(--success)" };
    case "child-failed":
      return { color: "var(--destructive)" };
    case "child-interrupted":
    case "child-needs-attention":
      return { color: "var(--warning)" };
    default:
      return undefined;
  }
}

function generatedConversationIconName(
  sourceKind: GeneratedConversationSourceKind,
  originKind: ThreadOriginKind | null,
  systemMessageKind: SystemMessageKind,
): IconName {
  if (originKind === "fork") {
    return "Fork";
  }
  switch (sourceKind) {
    case "agent":
      return "MessageSquare";
    case "system":
      return systemMessageIconName(systemMessageKind);
  }
}

interface GeneratedAgentSourceTitleProps {
  onTitleAction?: TimelineTitleActionResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  sourceIsPluginSideChat: boolean;
  sourceName: string;
  sourceProjectId: string | null;
  sourceThreadId: string | null;
  title: TimelineTitle;
}

function GeneratedAgentSourceTitle({
  onTitleAction,
  resolveSegmentLinkHref,
  sourceIsPluginSideChat,
  sourceName,
  sourceProjectId,
  sourceThreadId,
  title,
}: GeneratedAgentSourceTitleProps) {
  const sourceDisplayName = useThreadTitleDisplayText(sourceName);
  const sourceTitleAction =
    title.action && onTitleAction ? onTitleAction(title.action) : null;
  const sourceLinkHref =
    sourceThreadId !== null && !sourceIsPluginSideChat
      ? sourceProjectId !== null
        ? getThreadRoutePath({
            projectId: sourceProjectId,
            threadId: sourceThreadId,
          })
        : (resolveSegmentLinkHref?.({
            kind: "thread",
            threadId: sourceThreadId,
          }) ?? null)
      : null;
  const leadIn = title.segments[0]?.text ?? "Message from";

  return (
    <span
      className="inline-flex min-w-0 max-w-full items-center gap-1 overflow-hidden whitespace-nowrap text-sm leading-5"
      title={`${leadIn} ${sourceDisplayName}`}
    >
      <span className="shrink-0 whitespace-pre text-muted-foreground">
        {leadIn}
      </span>{" "}
      {sourceThreadId === null ? (
        <span className="min-w-0 truncate font-medium text-foreground opacity-70">
          {sourceDisplayName}
        </span>
      ) : (
        <PromptMentionPill
          resource={{
            kind: "thread",
            threadId: sourceThreadId,
            ...(sourceProjectId === null ? {} : { projectId: sourceProjectId }),
            label: sourceDisplayName,
          }}
          serializedText={`@thread:${sourceThreadId}`}
          linkHref={sourceLinkHref ?? undefined}
          onActivate={sourceTitleAction ?? undefined}
        />
      )}
    </span>
  );
}

function systemMessageIsTitleOnly(
  sourceKind: GeneratedConversationSourceKind,
  systemMessageKind: SystemMessageKind,
): boolean {
  if (sourceKind !== "system") {
    return false;
  }
  return (
    systemMessageKind === "ownership-assigned" ||
    systemMessageKind === "ownership-removed"
  );
}

interface PluginSenderMessageProps {
  linkRouting?: MarkdownLinkRouting;
  mentions: readonly PromptTextMention[];
  pluginId: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  sourceName: string;
  sourceProjectId: string | null;
  sourceThreadId: string;
  text: string;
}

/**
 * A message a plugin's own thread sent (the Director): one row with its name, then the message.
 * The name opens that thread. The plugin gives the row its icon and color through `data-plugin-sender`.
 */
export function PluginSenderMessage({
  linkRouting,
  mentions,
  pluginId,
  resolveMentionLink,
  resolveSegmentLinkHref,
  sourceName,
  sourceProjectId,
  sourceThreadId,
  text,
}: PluginSenderMessageProps) {
  const name = useThreadTitleDisplayText(sourceName);
  const href =
    sourceProjectId !== null
      ? getThreadRoutePath({
          projectId: sourceProjectId,
          threadId: sourceThreadId,
        })
      : (resolveSegmentLinkHref?.({
          kind: "thread",
          threadId: sourceThreadId,
        }) ?? null);
  const nameClassName =
    "shrink-0 text-[12.5px] font-semibold text-muted-foreground no-underline";
  return (
    <div className="w-full py-1">
      <div
        data-plugin-sender={pluginId}
        className="flex items-baseline gap-2 rounded-md py-2 pl-2.5 pr-3 text-sm leading-relaxed text-foreground"
      >
        {href === null ? (
          <span data-plugin-sender-name="" className={nameClassName}>
            {name}
          </span>
        ) : (
          <RouteAnchor
            data-plugin-sender-name=""
            className={cn(nameClassName, "hover:underline")}
            href={href}
          >
            {name}
          </RouteAnchor>
        )}
        <div className="min-w-0 flex-1">
          <MarkdownPreview
            content={text}
            imagePolicy="alt-text"
            linkRouting={linkRouting}
            promptMentions={{
              mentions,
              resolveLinkHref: resolveSegmentLinkHref,
              resolveMentionLink,
            }}
            threadMentions={{
              mentions,
              preserveSoftBreaks: true,
              resolveLinkHref: resolveSegmentLinkHref,
            }}
          />
        </div>
      </div>
    </div>
  );
}

const COLLAPSED_MARKDOWN_PREVIEW_CLASS = cn(
  "[&_p]:!m-0 [&_p]:inline",
  "[&_ul]:!m-0 [&_ol]:!m-0 [&_ul]:!pl-0 [&_ol]:!pl-0 [&_li]:!m-0 [&_li]:inline",
  "[&_h1]:!m-0 [&_h2]:!m-0 [&_h3]:!m-0 [&_h4]:!m-0",
  "[&_h1]:inline [&_h2]:inline [&_h3]:inline [&_h4]:inline",
  "[&_h1]:!text-sm [&_h2]:!text-sm [&_h3]:!text-sm [&_h4]:!text-sm",
  "[&_pre]:!m-0 [&_pre]:!inline [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:!border-0",
  "[&_blockquote]:!m-0 [&_blockquote]:inline [&_blockquote]:!border-0 [&_blockquote]:!pl-0",
);

export const GeneratedConversationMessage = memo(
  function GeneratedConversationMessage({
    attachmentItems,
    originKind,
    mentions,
    onOpenLink,
    onOpenLocalFileLink,
    projectId,
    resolveMentionLink,
    resolveSegmentLinkHref,
    onTitleAction,
    sourceKind,
    sourceName,
    sourceProjectId,
    sourceThreadId,
    sourceIsPluginSideChat,
    systemMessageKind,
    systemMessageSubject,
    text,
    threadId,
    turnRequest,
    workspaceRootPath,
  }: GeneratedConversationMessageProps) {
    const trimStartLength = text.length - text.trimStart().length;
    const messageText = text.trim();
    const messageMentions = useMemo(
      () =>
        shiftMentionsToTextRange({
          mentions,
          rangeStart: trimStartLength,
          rangeEnd: trimStartLength + messageText.length,
        }),
      [mentions, messageText.length, trimStartLength],
    );
    const requestLabel = turnRequestLabel(turnRequest);
    const childThreadId =
      systemMessageSubject?.kind === "thread"
        ? systemMessageSubject.threadId
        : null;
    const childTitle =
      systemMessageSubject?.kind === "thread"
        ? systemMessageSubject.threadName
        : null;
    const loginFailure = useMemo(
      () =>
        sourceKind === "system" && systemMessageKind === "child-failed"
          ? childLoginFailure(messageText)
          : null,
      [messageText, sourceKind, systemMessageKind],
    );
    const loginFix = useMemo(
      () =>
        loginFailure ? (
          <ChildLoginFix
            failure={loginFailure}
            childThreadId={childThreadId}
            childTitle={childTitle}
            parentThreadId={threadId}
          />
        ) : null,
      [childThreadId, childTitle, loginFailure, threadId],
    );
    const linkRouting = useMemo<MarkdownLinkRouting | undefined>(
      () =>
        buildMarkdownMessageLinkRouting({
          onOpenLink,
          onOpenLocalFileLink,
          threadId,
          workspaceRootPath,
        }),
      [onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath],
    );
    const title = useMemo(
      () =>
        generatedConversationTitle({
          loginFailure: loginFailure !== null,
          originKind,
          sourceKind,
          sourceName,
          sourceThreadId,
          sourceIsPluginSideChat,
          systemMessageKind,
          systemMessageSubject,
        }),
      [
        loginFailure,
        originKind,
        sourceKind,
        sourceName,
        sourceThreadId,
        sourceIsPluginSideChat,
        systemMessageKind,
        systemMessageSubject,
      ],
    );
    const sourceTitleContent =
      sourceKind === "agent" ? (
        <GeneratedAgentSourceTitle
          onTitleAction={onTitleAction}
          resolveSegmentLinkHref={resolveSegmentLinkHref}
          sourceIsPluginSideChat={sourceIsPluginSideChat}
          sourceName={sourceName}
          sourceProjectId={sourceProjectId}
          sourceThreadId={sourceThreadId}
          title={title}
        />
      ) : undefined;
    const leadingIcon = generatedConversationIconName(
      sourceKind,
      originKind,
      systemMessageKind,
    );
    const titleOnly = systemMessageIsTitleOnly(sourceKind, systemMessageKind);
    const hasExpandedOnlyContent =
      attachmentItems.filePaths.length > 0 ||
      attachmentItems.imageItems.length > 0 ||
      requestLabel !== null;
    const collapsedPreviewSource =
      generatedConversationCollapsedPreview(messageText);
    const collapsedPreviewTextRef = useRef<HTMLElement | null>(null);
    const setCollapsedPreviewTextRef = useCallback(
      (element: HTMLElement | null) => {
        collapsedPreviewTextRef.current = element;
      },
      [],
    );
    const collapsedPreviewOverflowMeasurement = useOverflowMeasurement({
      elementRef: collapsedPreviewTextRef,
      enabled: !titleOnly && messageText.length > 0,
      measurementKey: messageText,
    });
    const expandable =
      !titleOnly &&
      (loginFix !== null ||
        hasExpandedOnlyContent ||
        collapsedPreviewSource.hasAdditionalBodyLines ||
        collapsedPreviewSource.wasCapped ||
        collapsedPreviewOverflowMeasurement === "overflowing");
    const hideManualContinuation =
      collapsedPreviewOverflowMeasurement === "overflowing";
    const collapsedPreviewBody = clipMentionTextToVisibleRange({
      mentions: messageMentions,
      rangeStart: 0,
      text: collapsedPreviewSource.text,
    });
    const collapsedPreviewMarkdown =
      collapsedPreviewSource.wasCapped ||
      collapsedPreviewSource.hasAdditionalBodyLines
        ? closeUnterminatedMarkdownCodeSpan(collapsedPreviewBody.text)
        : collapsedPreviewBody.text;
    const suppressGeneratedAgentImages =
      sourceKind === "agent" && !sourceIsPluginSideChat;
    const collapsedPreview = loginFix ? (
      <div className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}>{loginFix}</div>
    ) : !titleOnly && collapsedPreviewBody.text ? (
        <div
          className={`${NESTED_TIMELINE_GROUP_LINE_CLASS_NAME} max-w-full min-w-0`}
        >
          <div className="flex min-w-0 items-baseline truncate pl-2 text-sm leading-relaxed text-foreground">
            <div ref={setCollapsedPreviewTextRef} className="min-w-0 truncate">
              {collapsedPreviewSource.parseAsMarkdown ? (
                <MarkdownPreview
                  content={collapsedPreviewMarkdown}
                  imagePolicy={
                    suppressGeneratedAgentImages ? "alt-text" : "render"
                  }
                  linkRouting={linkRouting}
                  promptMentions={{
                    mentions: collapsedPreviewBody.mentions,
                    resolveLinkHref: resolveSegmentLinkHref,
                    resolveMentionLink,
                  }}
                  threadMentions={{
                    mentions: collapsedPreviewBody.mentions,
                    preserveSoftBreaks: true,
                    resolveLinkHref: resolveSegmentLinkHref,
                  }}
                  className={COLLAPSED_MARKDOWN_PREVIEW_CLASS}
                />
              ) : (
                <span>{collapsedPreviewBody.text}</span>
              )}
            </div>
            {expandable ? (
              <span
                className={cn(
                  "shrink-0 text-muted-foreground",
                  hideManualContinuation && "invisible",
                )}
              >
                ...
              </span>
            ) : null}
          </div>
        </div>
      ) : null;
    const renderBody = useCallback(
      () => (
        <div className={NESTED_TIMELINE_GROUP_LINE_CLASS_NAME}>
          {loginFix}
          <div
            className={cn(
              "pl-2 text-sm leading-relaxed text-foreground",
              loginFix && "mt-2 text-muted-foreground",
            )}
          >
            {messageText ? (
              <MarkdownPreview
                content={messageText}
                imagePolicy={
                  suppressGeneratedAgentImages ? "alt-text" : "render"
                }
                linkRouting={linkRouting}
                promptMentions={{
                  mentions: messageMentions,
                  resolveLinkHref: resolveSegmentLinkHref,
                  resolveMentionLink,
                }}
                threadMentions={{
                  mentions: messageMentions,
                  preserveSoftBreaks: true,
                  resolveLinkHref: resolveSegmentLinkHref,
                }}
              />
            ) : (
              <p className="text-muted-foreground">
                {generatedConversationEmptyText(sourceKind)}
              </p>
            )}
            <ConversationAttachments
              align="start"
              filePaths={attachmentItems.filePaths}
              imageItems={attachmentItems.imageItems}
              onOpenLocalFileLink={onOpenLocalFileLink}
              projectId={projectId}
            />
            {requestLabel ? (
              <div className="mt-1 flex items-center justify-start gap-2">
                <TurnRequestLabel turnRequest={turnRequest} />
              </div>
            ) : null}
          </div>
        </div>
      ),
      [
        attachmentItems.filePaths,
        attachmentItems.imageItems,
        linkRouting,
        loginFix,
        messageText,
        messageMentions,
        onOpenLocalFileLink,
        projectId,
        resolveSegmentLinkHref,
        resolveMentionLink,
        sourceKind,
        suppressGeneratedAgentImages,
        requestLabel,
        turnRequest,
      ],
    );

    return (
      <ExpandableTimelineRow
        title={title}
        titleContent={sourceTitleContent}
        collapsedPreview={collapsedPreview}
        expandable={expandable}
        leadingIcon={loginFix ? "Lock" : leadingIcon}
        leadingIconStyle={
          loginFix
            ? { color: "var(--warning)" }
            : sourceKind === "system"
              ? systemMessageIconStyle(systemMessageKind)
              : undefined
        }
        resolveSegmentLinkHref={resolveSegmentLinkHref}
        onTitleAction={onTitleAction}
        renderBody={renderBody}
      />
    );
  },
);
