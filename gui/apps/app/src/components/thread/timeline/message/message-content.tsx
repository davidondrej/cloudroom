import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  boundedMarkdownPreview, boundedMarkdownTail, closeUnterminatedMarkdownCodeSpan, computeMutedPrefixLength,
  showPageElementsInline, splitMessageContextSegments, turnRequestLabel, USER_MESSAGE_CHAR_CAP, withoutLoopNote,
  type MessageContextBlockSegment, type MessageContextTextSegment, type PromptDraftAttachment,
} from "@cloudroom/client-core";
import type { PromptTextMention, ThreadOriginKind } from "@cloudroom/domain";
import type { TimelineConversationAttachments, TimelineRowBase, TimelineUserConversationRow } from "@cloudroom/server-contract";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { fileNameFromPath } from "@cloudroom/thread-view";
import { isPhoneApp } from "@/cloud/phone-relay";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing.js";
import { parseLocalFileHref, resolveRelativeLocalFileHref } from "@/components/ui/markdown-local-file-link.js";
import { EMPTY_MESSAGE_DIRECTIVE_REGISTRY, useMessageDirectiveRegistry, type MarkdownMessageDirectives } from "@/components/ui/markdown-message-directives.js";
import { buildMarkdownMessageLinkRouting } from "@/components/ui/markdown-message-link-routing";
import { usePluginFences } from "@/components/ui/markdown-plugin-fence";
import { MarkdownPreview, type MarkdownThreadMentions } from "@/components/ui/markdown-preview.js";
import type { MarkdownPromptMentions } from "@/components/ui/markdown-prompt-mentions.js";
import { useSlowRenderSpan } from "@/lib/perf";
import { AutoSaveUploadsCard } from "../AutoSaveUploadsCard.js";
import { ClaudeContextReportCard, parseClaudeContextReport } from "../ClaudeContextReport.js";
import { DraftMessageProvider } from "../DraftEditor.js";
import { ChoiceMessageProvider } from "../MessageChoices.js";
import { MessageContextGroup } from "../MessageContextChip.js";
import { ReportReplyDialog } from "../ReportReplyDialog.js";
import { repairStreamingMarkdownTail, splitStreamingMarkdown } from "../model/markdown-streaming.js";
import type {
  ThreadTimelineAddToChatHandler, ThreadTimelineLinkHandler, ThreadTimelineLocalFileLinkHandler,
  ThreadTimelinePluginMessageAction, UserAttachmentImageSrcResolver,
} from "../model/timeline-contracts.js";
import { TurnRequestLabel } from "../primitives/status-widgets.js";
import { buildAttachmentItems, ConversationAttachments, type ConversationAttachmentItems } from "../prose/attachments.js";
import { clipMentionTextToVisibleRange, shiftMentionsToTextRange } from "../prose/mentions.js";
import {
  ConversationMessageCollapsedDivider, ConversationMessageOverflowToggle, useHiddenLineCount, useIsOverflowing,
} from "../prose/overflow.js";
import { SelectableMessageProse, type MessageProseSelection } from "../prose/selectable-prose.js";
import type { TimelineTitleActionResolver, TimelineTitleLinkResolver } from "../work/row-chrome.js";
import { MessageActionBar, PROSE_COLUMN_INSET_CLASS } from "./action-bar.js";
import { generatedConversationBodySlice, GeneratedConversationMessage, PluginSenderMessage } from "./generated-message.js";

/** Lines a collapsed message still shows: 12 at the start, 8 at the end. */
const COLLAPSED_VISIBLE_LINES = 20;
const HEAD_MASK = "linear-gradient(to bottom, black calc(100% - 1.25rem), transparent)";
const TAIL_MASK = "linear-gradient(to top, black calc(100% - 1rem), transparent)";
const HEAD_FADE: CSSProperties = { maskImage: HEAD_MASK, WebkitMaskImage: HEAD_MASK };
const TAIL_FADE: CSSProperties = { maskImage: TAIL_MASK, WebkitMaskImage: TAIL_MASK };
const ASSISTANT_MENTIONS: MarkdownThreadMentions = { mentions: [], preserveSoftBreaks: false };
const TAIL_STREAM_CLASS =
  "[&>h1:first-child]:mt-4 [&>h2:first-child]:mt-4 [&>h3:first-child]:mt-3 [&>h4:first-child]:mt-3 [&>h5:first-child]:mt-2 [&>h6:first-child]:mt-2";

interface BaseProps {
  attachments: TimelineConversationAttachments | null;
  createdAt?: number;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  onOpenPluginPanel?: MarkdownMessageDirectives["openThreadPanel"];
  pluginActions?: readonly ThreadTimelinePluginMessageAction[];
  projectId?: string;
  resolveUserAttachmentImageSrc?: UserAttachmentImageSrcResolver;
  text: string;
  workspaceRootPath?: string;
}

export interface UserMessageProps extends BaseProps {
  role: "user";
  mobileActionDisplay?: "inline" | "overflow";
  originKind: ThreadOriginKind | null;
  initiator: TimelineUserConversationRow["initiator"];
  mentions: readonly PromptTextMention[];
  onAddToChat?: ThreadTimelineAddToChatHandler;
  onEdit?: () => void;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  onOpenLink?: ThreadTimelineLinkHandler;
  onTitleAction?: TimelineTitleActionResolver;
  senderThreadId: TimelineUserConversationRow["senderThreadId"];
  senderThreadProjectId?: string;
  senderThreadTitle: string | null;
  senderIsPluginSideChat: boolean;
  /** Set when a plugin's own thread (the Director) sent it. */
  senderPluginId?: string | null;
  systemMessageKind: TimelineUserConversationRow["systemMessageKind"];
  systemMessageSubject: TimelineUserConversationRow["systemMessageSubject"];
  threadId?: string;
  turnRequest: TimelineUserConversationRow["turnRequest"];
}

export interface AssistantMessageProps extends BaseProps, Pick<TimelineRowBase, "id" | "threadId" | "turnId"> {
  role: "assistant";
  onOpenLink?: ThreadTimelineLinkHandler;
  onAddToChat?: ThreadTimelineAddToChatHandler;
  onFork?: () => void;
  onSendToMain?: () => void;
  forkDisabled?: boolean;
  onSelectProse?: (selection: MessageProseSelection | null) => void;
  showActions: boolean;
  isFinalMessage?: boolean;
  isLatestMessage?: boolean;
  mobileActionDisplay: "inline" | "overflow";
  streaming: boolean;
}

export type ConversationMessageContentProps = UserMessageProps | AssistantMessageProps;

function UserMarkdownBlock({ linkRouting, mentions, parseAsMarkdown, resolveMentionLink, resolveSegmentLinkHref, text }: {
  linkRouting?: MarkdownLinkRouting;
  mentions: readonly PromptTextMention[];
  parseAsMarkdown: boolean;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  text: string;
}) {
  const promptMentions = useMemo<MarkdownPromptMentions>(
    () => ({ mentions, resolveLinkHref: resolveSegmentLinkHref, resolveMentionLink }),
    [mentions, resolveMentionLink, resolveSegmentLinkHref],
  );
  const threadMentions = useMemo<MarkdownThreadMentions>(() => ({ mentions, preserveSoftBreaks: true }), [mentions]);
  return parseAsMarkdown
    ? <MarkdownPreview content={text} promptMentions={promptMentions} threadMentions={threadMentions} linkRouting={linkRouting} />
    : <div dir="auto">{text}</div>;
}

/** The visible end of a collapsed message. Visual copy: screen readers and Tab skip it. */
function InertTailSlice({ children, contentKey }: { children: ReactNode; contentKey: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    for (const el of ref.current?.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]") ?? []) {
      el.tabIndex = -1;
    }
  }, [contentKey]);
  return (
    <div ref={ref} aria-hidden className="flex h-[calc(8lh+1.25rem)] flex-col justify-end overflow-hidden break-words" style={TAIL_FADE}>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/**
 * A message taller than 22 lines collapses to its start and its end, with a divider between them.
 * Keeps the collapsed bubble as tall as before: 12 lines + 2-line divider + 8 lines and 1.25rem.
 */
function CollapsibleUserText({ linkRouting, mentions, resolveMentionLink, resolveSegmentLinkHref, text, mutePrefixLength }: {
  linkRouting?: MarkdownLinkRouting;
  mentions: readonly PromptTextMention[];
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  text: string;
  mutePrefixLength?: number;
}) {
  const hasMuted = typeof mutePrefixLength === "number" && mutePrefixLength > 0 && mutePrefixLength < text.length;
  const mutedHead = hasMuted ? text.slice(0, mutePrefixLength) : null;
  const mainText = hasMuted ? text.slice(mutePrefixLength) : text;
  const mainOffset = hasMuted ? mutePrefixLength : 0;

  const [expanded, setExpanded] = useState(false);
  const measureRef = useRef<HTMLDivElement>(null);
  const overCap = mainText.length > USER_MESSAGE_CHAR_CAP;
  const capped = !expanded && overCap ? boundedMarkdownPreview(mainText, USER_MESSAGE_CHAR_CAP) : null;
  const shownText = capped?.text ?? mainText;

  const clipped = useMemo(() => clipMentionTextToVisibleRange({ mentions, rangeStart: mainOffset, text: shownText }), [mainOffset, mentions, shownText]);
  const overflowing = useIsOverflowing({ elementRef: measureRef, enabled: !expanded, measurementKey: clipped.text });
  const collapsed = !expanded && (overCap || overflowing);

  const tail = useMemo(() => {
    if (!collapsed) return null;
    const preview = boundedMarkdownTail(mainText, USER_MESSAGE_CHAR_CAP);
    const tailMentions = shiftMentionsToTextRange({ mentions, rangeStart: mainOffset + preview.sourceStart, rangeEnd: mainOffset + mainText.length })
      .map((m) => ({ ...m, start: m.start + preview.prefixLength, end: m.end + preview.prefixLength }));
    return { ...preview, mentions: tailMentions };
  }, [collapsed, mainOffset, mainText, mentions]);

  const hiddenLines = useHiddenLineCount({
    elementRef: measureRef, enabled: collapsed, measurementKey: clipped.text,
    scale: mainText.length / Math.max(shownText.length, 1), visibleLines: COLLAPSED_VISIBLE_LINES,
  });

  // The toggle button unmounts on click, so hand focus to the one that appears.
  const nextFocusRef = useRef<"expand" | "collapse" | null>(null);
  const setOpen = (next: boolean) => { nextFocusRef.current = next ? "collapse" : "expand"; setExpanded(next); };
  const bindFocus = (slot: "expand" | "collapse") => (btn: HTMLButtonElement | null) => {
    if (btn && nextFocusRef.current === slot) { nextFocusRef.current = null; btn.focus({ preventScroll: true }); }
  };

  return (
    <>
      {mutedHead !== null ? <span className="line-clamp-1 text-muted-foreground" title={mutedHead.trimEnd()}>{mutedHead}</span> : null}
      <div data-image-gallery-clipped={!expanded ? "" : undefined} className={cn(collapsed && "h-[12lh] overflow-hidden")} style={collapsed ? HEAD_FADE : undefined}>
        {/* Keeps the 22-line clamp so overflow is measured as before. */}
        <div ref={measureRef} className={cn("break-words", !expanded && "max-h-[22lh] overflow-hidden")}>
          <UserMarkdownBlock
            linkRouting={linkRouting} mentions={clipped.mentions} parseAsMarkdown={capped?.parseAsMarkdown !== false}
            resolveMentionLink={resolveMentionLink} resolveSegmentLinkHref={resolveSegmentLinkHref}
            text={capped?.wasCapped ? closeUnterminatedMarkdownCodeSpan(clipped.text) : clipped.text}
          />
        </div>
      </div>
      {tail ? (
        <>
          <ConversationMessageCollapsedDivider approximate={capped !== null} buttonRef={bindFocus("expand")} hiddenLines={hiddenLines} onExpand={() => setOpen(true)} />
          <InertTailSlice contentKey={tail.text}>
            <UserMarkdownBlock
              linkRouting={linkRouting} mentions={tail.mentions} parseAsMarkdown={tail.parseAsMarkdown}
              resolveMentionLink={resolveMentionLink} resolveSegmentLinkHref={resolveSegmentLinkHref} text={tail.text}
            />
          </InertTailSlice>
        </>
      ) : null}
      {expanded ? <ConversationMessageOverflowToggle buttonRef={bindFocus("collapse")} expanded onToggle={() => setOpen(false)} /> : null}
    </>
  );
}

function groupContextParts(text: string) {
  const segments = splitMessageContextSegments(text);
  if (!segments.some((s) => s.kind === "context")) return null;
  const groups: Array<{ kind: "contexts"; items: MessageContextBlockSegment[] } | MessageContextTextSegment> = [];
  for (const seg of segments) {
    if (seg.kind === "context") {
      const last = groups.at(-1);
      if (last?.kind === "contexts") last.items.push(seg);
      else groups.push({ kind: "contexts", items: [seg] });
    } else if (seg.text.trim()) {
      groups.push(seg);
    }
  }
  return groups;
}

function UserMessageView({ props, attachmentItems, draftAttachments }: {
  props: UserMessageProps;
  attachmentItems: ConversationAttachmentItems;
  draftAttachments: readonly PromptDraftAttachment[];
}) {
  const { initiator, mentions, onOpenLink, onOpenLocalFileLink, projectId, resolveMentionLink, resolveSegmentLinkHref, text, threadId, turnRequest, workspaceRootPath } = props;
  const linkRouting = useMemo(
    () => buildMarkdownMessageLinkRouting({ onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath }),
    [onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath],
  );

  const isGenerated = (initiator === "agent" && props.senderThreadId !== null) || initiator === "system";
  const generated =
    initiator === "agent" && props.senderThreadId !== null
      ? {
          sourceKind: "agent" as const,
          sourceName: props.senderIsPluginSideChat ? "side chat" : (props.senderThreadTitle ?? "Agent"),
          sourceProjectId: props.senderThreadProjectId ?? null,
          sourceThreadId: props.senderThreadId,
          sourceIsPluginSideChat: props.senderIsPluginSideChat,
          originKind: props.originKind,
        }
      : initiator === "system"
        ? { sourceKind: "system" as const, sourceName: "Cloudroom", sourceProjectId: null, sourceThreadId: null, sourceIsPluginSideChat: false, originKind: null }
        : null;

  const shown = useMemo(() => showPageElementsInline(text, mentions), [mentions, text]);
  const contextParts = useMemo(() => (isGenerated ? null : groupContextParts(shown.text)), [isGenerated, shown.text]);

  if (generated) {
    const body = generatedConversationBodySlice({ initiator, text });
    const bodyMentions = shiftMentionsToTextRange({ mentions, rangeStart: body.startOffset, rangeEnd: body.startOffset + body.text.length });
    if (props.senderPluginId != null && generated.sourceThreadId !== null) {
      return (
        <PluginSenderMessage
          linkRouting={linkRouting} mentions={bodyMentions} pluginId={props.senderPluginId}
          resolveMentionLink={resolveMentionLink} resolveSegmentLinkHref={resolveSegmentLinkHref}
          sourceName={generated.sourceName} sourceProjectId={generated.sourceProjectId} sourceThreadId={generated.sourceThreadId} text={body.text}
        />
      );
    }
    return (
      <GeneratedConversationMessage
        {...generated} attachmentItems={attachmentItems} mentions={bodyMentions} onOpenLink={onOpenLink} onOpenLocalFileLink={onOpenLocalFileLink}
        projectId={projectId} resolveMentionLink={resolveMentionLink} resolveSegmentLinkHref={resolveSegmentLinkHref} onTitleAction={props.onTitleAction}
        systemMessageKind={props.systemMessageKind} systemMessageSubject={props.systemMessageSubject} text={body.text}
        threadId={threadId} turnRequest={turnRequest} workspaceRootPath={workspaceRootPath}
      />
    );
  }

  const mutedLen = computeMutedPrefixLength(initiator, text);
  const trimmed = text.trim();

  return (
    <div className="w-full" data-message-column="">
      <div className="group/message ml-auto flex w-fit max-w-[70%] flex-col items-end">
        {turnRequestLabel(turnRequest) !== null ? (
          <div className="mb-1 flex items-center justify-end gap-2">
            <TurnRequestLabel turnRequest={turnRequest} icon="ArrowTurnForward" />
          </div>
        ) : null}
        <div className="flex w-fit max-w-full flex-col items-end">
          <div data-user-message-bubble="" className="max-w-full rounded-xl bg-background px-4 py-2.5 text-sm leading-relaxed text-foreground shadow-message dark:bg-surface-recessed">
            {contextParts ? (
              <div className="space-y-2">
                {contextParts.map((part, i) =>
                  part.kind === "contexts" ? (
                    <MessageContextGroup key={`ctx-${i}`} items={part.items} />
                  ) : (
                    <CollapsibleUserText
                      key={`txt-${part.start}`}
                      mentions={shiftMentionsToTextRange({ mentions: shown.mentions, rangeStart: part.start, rangeEnd: part.end })}
                      resolveMentionLink={resolveMentionLink} resolveSegmentLinkHref={resolveSegmentLinkHref} linkRouting={linkRouting} text={part.text}
                      mutePrefixLength={part.start === 0 && mutedLen > 0 ? Math.min(mutedLen, part.text.length) : undefined}
                    />
                  ),
                )}
              </div>
            ) : trimmed ? (
              <CollapsibleUserText
                mentions={shown.mentions} resolveMentionLink={resolveMentionLink} resolveSegmentLinkHref={resolveSegmentLinkHref}
                linkRouting={linkRouting} text={shown.text} mutePrefixLength={mutedLen || undefined}
              />
            ) : (
              <p className="text-muted-foreground">Sent attachments</p>
            )}
            <ConversationAttachments align="end" filePaths={attachmentItems.filePaths} imageItems={attachmentItems.imageItems} onOpenLocalFileLink={onOpenLocalFileLink} projectId={projectId} />
          </div>
          <MessageActionBar
            messageText={trimmed} alignment="end" mobileActionDisplay={props.mobileActionDisplay ?? "overflow"}
            addToChatAttachments={draftAttachments} copyImageUrl={attachmentItems.imageItems[0]?.src}
            createdAt={props.createdAt} onAddToChat={props.onAddToChat} onEdit={props.onEdit} pluginActions={props.pluginActions ?? []}
          />
          {draftAttachments.length > 0 ? <AutoSaveUploadsCard projectId={projectId} paths={draftAttachments.map((a) => a.path)} /> : null}
        </div>
      </div>
    </div>
  );
}

function AssistantMessageView({ props, text, attachmentItems, draftAttachments }: {
  props: AssistantMessageProps;
  text: string;
  attachmentItems: ConversationAttachmentItems;
  draftAttachments: readonly PromptDraftAttachment[];
}) {
  const { id, isLatestMessage = false, onAddToChat, onOpenLink, onOpenLocalFileLink, onOpenPluginPanel, projectId, streaming, threadId, turnId, workspaceRootPath } = props;
  const split = useMemo(() => (streaming ? splitStreamingMarkdown(text) : null), [streaming, text]);
  const contextReport = useMemo(() => (streaming ? null : parseClaudeContextReport(text)), [streaming, text]);

  // Only the phone app reports a reply (#4747): its relay takes the report with the Mac on or off.
  const [reportOpen, setReportOpen] = useState(false);
  const canReport = !streaming && threadId !== undefined && text.trim().length > 0 && isPhoneApp();
  const hasDraft = text.includes("```draft");
  const draftCtx = useMemo(() => (hasDraft ? { messageId: id, threadId, streaming, onAddToChat } : null), [hasDraft, id, onAddToChat, streaming, threadId]);
  const hasChoices = text.includes("```choices");
  const choiceCtx = useMemo(() => (hasChoices ? { threadId, streaming, isLatestMessage } : null), [hasChoices, isLatestMessage, streaming, threadId]);
  const liveTail = useMemo(() => (streaming ? repairStreamingMarkdownTail(split?.tail ?? text) : (split?.tail ?? text)), [split, streaming, text]);
  const linkRouting = useMemo(
    () => buildMarkdownMessageLinkRouting({ messageId: id, onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath }),
    [id, onOpenLink, onOpenLocalFileLink, threadId, workspaceRootPath],
  );

  const directiveRegistry = useMessageDirectiveRegistry();
  const openWorkspaceFile = useMemo<MarkdownMessageDirectives["openWorkspaceFile"]>(() => {
    if (!onOpenLocalFileLink || !workspaceRootPath) return null;
    return (path) => {
      const href = resolveRelativeLocalFileHref({ baseDir: workspaceRootPath, href: path, rootPath: workspaceRootPath });
      if (!href) return false;
      const link = parseLocalFileHref({ absoluteLinks: { kind: "contained", rootPath: workspaceRootPath }, href });
      return link ? onOpenLocalFileLink(link) : false;
    };
  }, [onOpenLocalFileLink, workspaceRootPath]);

  const messageMeta = useMemo(() => ({ id, threadId, turnId, projectId: projectId ?? null }), [id, projectId, threadId, turnId]);
  const pluginFences = usePluginFences(text, { message: messageMeta, openThreadPanel: onOpenPluginPanel, streaming });
  // In two trees, a plugin's code block would lose its state when it settles.
  const useTwoTrees = split !== null && pluginFences === undefined;
  // Codex citations become links even before (or without) any plugin registering a directive, e.g. on the phone with the Mac off (#4474).
  const hasCodexCitation = text.includes(":codex-file-citation");
  const directives = useMemo<MarkdownMessageDirectives | undefined>(() => {
    if (!(directiveRegistry && directiveRegistry.size > 0) && !hasCodexCitation) return undefined;
    return { registry: directiveRegistry ?? EMPTY_MESSAGE_DIRECTIVE_REGISTRY, message: messageMeta, openWorkspaceFile, openThreadPanel: onOpenPluginPanel ?? null };
  }, [directiveRegistry, hasCodexCitation, messageMeta, onOpenPluginPanel, openWorkspaceFile]);

  return (
    <div className={cn("group/message w-full text-sm font-normal leading-relaxed", PROSE_COLUMN_INSET_CLASS)} data-message-column="" data-assistant-final-message={props.isFinalMessage ? "" : undefined}>
      {contextReport ? (
        <ClaudeContextReportCard report={contextReport} />
      ) : (
        <SelectableMessageProse onSelect={props.onSelectProse}>
          <DraftMessageProvider value={draftCtx}>
            <ChoiceMessageProvider value={choiceCtx}>
              <MarkdownPreview
                className={useTwoTrees ? "[&>p:last-child]:mb-2" : undefined}
                content={(split?.settled ?? "") + (useTwoTrees ? "" : liveTail)}
                incrementalBlocks linkRouting={linkRouting} messageDirectives={directives} pluginFences={pluginFences} threadMentions={ASSISTANT_MENTIONS}
              />
              {useTwoTrees ? (
                <MarkdownPreview
                  className={TAIL_STREAM_CLASS} content={liveTail} sourcePrefix={split.settled}
                  incrementalBlocks linkRouting={linkRouting} messageDirectives={directives} threadMentions={ASSISTANT_MENTIONS}
                />
              ) : null}
            </ChoiceMessageProvider>
          </DraftMessageProvider>
        </SelectableMessageProse>
      )}
      <ConversationAttachments filePaths={attachmentItems.filePaths} imageItems={attachmentItems.imageItems} onOpenLocalFileLink={onOpenLocalFileLink} projectId={projectId} />
      {props.showActions ? (
        <MessageActionBar
          messageText={text} alignment="start" mobileActionDisplay={props.mobileActionDisplay}
          addToChatAttachments={draftAttachments} copyImageUrl={attachmentItems.imageItems[0]?.src}
          createdAt={props.createdAt} onAddToChat={onAddToChat} onFork={props.onFork} onSendToMain={props.onSendToMain}
          onReport={canReport ? () => setReportOpen(true) : undefined} disabled={props.forkDisabled} pluginActions={props.pluginActions}
        />
      ) : canReport ? (
        /* Replies inside a finished turn or a subagent's output hide their actions, but can still be reported. */
        <MessageActionBar messageText="" alignment="start" mobileActionDisplay={props.mobileActionDisplay} onReport={() => setReportOpen(true)} />
      ) : null}
      {canReport && reportOpen ? <ReportReplyDialog text={text} threadId={threadId} open onOpenChange={setReportOpen} /> : null}
    </div>
  );
}

export function ConversationMessageContent(props: ConversationMessageContentProps) {
  useSlowRenderSpan("markdown");
  const { attachments, projectId, resolveUserAttachmentImageSrc } = props;
  const attachmentItems = useMemo(
    () => buildAttachmentItems({ attachments, projectId, resolveUserAttachmentImageSrc }),
    [attachments, projectId, resolveUserAttachmentImageSrc],
  );
  const draftAttachments = useMemo<PromptDraftAttachment[]>(
    () =>
      attachments
        ? [
            ...attachments.localImagePaths.map((path) => ({ type: "localImage" as const, path, name: fileNameFromPath(path), sizeBytes: 0 })),
            ...attachments.localFilePaths.map((path) => ({ type: "localFile" as const, path, name: fileNameFromPath(path), sizeBytes: 0 })),
          ]
        : [],
    [attachments],
  );

  return props.role === "user"
    ? <UserMessageView props={props} attachmentItems={attachmentItems} draftAttachments={draftAttachments} />
    : <AssistantMessageView props={props} text={withoutLoopNote(props.text)} attachmentItems={attachmentItems} draftAttachments={draftAttachments} />;
}
