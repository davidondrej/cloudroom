import { memo, useCallback, useContext } from "react";
import type { PromptInput } from "@cloudroom/domain";
import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import { useMessageHostReader } from "@/components/plugin/plugin-composer-host";
import { PublishPagesContext } from "@/components/ui/markdown-link-routing";
// Imported via top-level path so `vi.mock("./ConversationMessageContent.js")` intercepts cleanly.
import { ConversationMessageContent } from "../ConversationMessageContent.js";
import { LoopRunMarker, loopRun } from "../LoopRunMarker.js";
import type { ThreadTimelineInlineMessageEditor } from "../model/timeline-contracts.js";
import type { MessageProseSelection } from "../prose/selection-geometry.js";
import { RepoSyncRow, repoSyncNote } from "../RepoSyncRow.js";
import { SandboxResizeNotice, sandboxResize } from "../SandboxResizeNotice.js";
import {
  addMessageToChatHandler, LatestActionableAssistantMessageIdContext, LatestActionableUserMessageIdContext,
  LatestConversationRowIdContext, PagesContext, StreamingAssistantMessageIdContext, useTimelineRendererStaticContext,
} from "./contexts.js";
import { buildRowConsumerMessageActions, buildRowPluginMessageActions, type TimelineConversationViewRow } from "./projection.js";

function InlineEditorHost({ editor }: { editor: ThreadTimelineInlineMessageEditor }) {
  const bind = useCallback((el: HTMLDivElement | null) => editor.onHostElementChange(el), [editor]);
  return (
    <div className="ml-auto w-full max-w-[70%] max-md:max-w-full">
      <div ref={bind} data-sent-message-inline-editor-host="" />
    </div>
  );
}

const ConversationRowLeaf = memo(function ConversationRowLeaf({
  isFinalAssistantMessage, isLatestMessage, row, showAssistantMessageActions, mobileActionDisplay, streaming,
}: {
  isFinalAssistantMessage?: boolean;
  isLatestMessage: boolean;
  row: TimelineConversationViewRow;
  showAssistantMessageActions: boolean;
  mobileActionDisplay: "inline" | "overflow";
  streaming: boolean;
}) {
  const ctx = useTimelineRendererStaticContext();
  const getMessageHost = useMessageHostReader();
  if (row.role === "user" && ctx.inlineMessageEditor?.messageId === row.id) {
    return <InlineEditorHost editor={ctx.inlineMessageEditor} />;
  }
  if (row.role === "user") {
    const loop = loopRun(row.text);
    if (loop) return <LoopRunMarker run={loop} createdAt={row.createdAt} />;
    const resize = sandboxResize(row.text);
    if (resize) return <SandboxResizeNotice resize={resize} />;
    const sync = repoSyncNote(row.text);
    if (sync) return <RepoSyncRow note={sync} createdAt={row.createdAt} />;
  }

  const ref: ThreadChatMessageReference = {
    id: row.id, threadId: row.threadId, role: row.role, text: row.text,
    sourceSeqEnd: row.sourceSeqEnd, experimental_messageSeq: row.sourceSeqEnd,
  };
  const slotActions = buildRowPluginMessageActions({
    getMessageHost,
    slots: ctx.pluginMessageActions, timelineThreadId: ctx.threadId, message: ref, openThreadPanel: ctx.onOpenPluginPanel,
  });
  const consumerActions = ctx.consumerMessageActions.length > 0
    ? buildRowConsumerMessageActions({ actions: ctx.consumerMessageActions, message: ref })
    : [];
  const mergedActions = consumerActions.length > 0 ? [...(slotActions ?? []), ...consumerActions] : slotActions;

  const shared = {
    attachments: row.attachments, createdAt: row.createdAt, mobileActionDisplay, pluginActions: mergedActions,
    onOpenLink: ctx.onOpenLink, onOpenLocalFileLink: ctx.onOpenLocalFileLink, projectId: ctx.projectId,
    resolveUserAttachmentImageSrc: ctx.resolveUserAttachmentImageSrc, text: row.text, threadId: row.threadId,
    workspaceRootPath: ctx.workspaceRootPath,
  };

  if (row.role === "user") {
    const isForkSeed = row.initiator === "agent" && row.senderThreadId !== null && row.turnId === null;
    const editable =
      ctx.onEditMessage !== undefined && row.initiator === "user" && !row.turnRequest.isGrouped &&
      row.turnRequest.kind === "message" && row.turnRequest.status === "accepted" &&
      (row.attachments?.imageUrls.length ?? 0) === 0;
    const onEdit = editable
      ? () => {
          const input: PromptInput[] = [];
          if (row.text.trim()) input.push({ type: "text", text: row.text, mentions: [...row.mentions] });
          for (const path of row.attachments?.localImagePaths ?? []) input.push({ type: "localImage", path });
          for (const path of row.attachments?.localFilePaths ?? []) input.push({ type: "localFile", path });
          ctx.onEditMessage!({ messageId: row.id, expectedRequestSequence: row.sourceSeqStart, input });
        }
      : undefined;

    return (
      <ConversationMessageContent
        {...shared}
        role="user"
        originKind={isForkSeed ? ctx.threadOriginKind : null}
        initiator={row.initiator}
        mentions={row.mentions}
        onAddToChat={addMessageToChatHandler(ctx.onSelectionAddToChat, row.id, ctx.resolveMessageNumber)}
        onEdit={onEdit}
        resolveMentionLink={ctx.resolveMentionLink}
        resolveSegmentLinkHref={ctx.resolveSegmentLinkHref}
        onTitleAction={ctx.onTitleAction}
        senderThreadId={row.senderThreadId}
        senderThreadProjectId={row.sender?.projectId}
        senderThreadTitle={row.sender?.title ?? null}
        senderIsPluginSideChat={row.sender?.isSideChat ?? false}
        senderPluginId={row.sender?.pluginId ?? null}
        systemMessageKind={row.systemMessageKind}
        systemMessageSubject={row.systemMessageSubject}
        turnRequest={row.turnRequest}
      />
    );
  }

  return (
    <ConversationMessageContent
      {...shared}
      role="assistant"
      id={row.id}
      turnId={row.turnId}
      onAddToChat={addMessageToChatHandler(ctx.onMessageAddToChat, row.id, ctx.resolveMessageNumber)}
      onFork={ctx.onForkMessage ? () => ctx.onForkMessage!({ sourceSeqEnd: row.sourceSeqEnd }) : undefined}
      onSendToMain={ctx.onSendToMainMessage ? () => ctx.onSendToMainMessage!({ messageText: row.text }) : undefined}
      forkDisabled={!ctx.canSpawnChild}
      onSelectProse={
        ctx.reportProseSelection
          ? (sel: MessageProseSelection | null) =>
              ctx.reportProseSelection!(row.id, sel ? { ...sel, sourceSeqEnd: row.sourceSeqEnd } : null, ref)
          : undefined
      }
      onOpenPluginPanel={ctx.onOpenPluginPanel}
      showActions={showAssistantMessageActions}
      isFinalMessage={isFinalAssistantMessage}
      isLatestMessage={isLatestMessage}
      streaming={streaming}
    />
  );
});

export function ConversationRow({
  isFinalAssistantMessage, row, showAssistantMessageActions,
}: {
  isFinalAssistantMessage?: boolean;
  row: TimelineConversationViewRow;
  showAssistantMessageActions: boolean;
}) {
  const latestAssistantId = useContext(LatestActionableAssistantMessageIdContext);
  const latestUserId = useContext(LatestActionableUserMessageIdContext);
  const latestConversationId = useContext(LatestConversationRowIdContext);
  const streamingId = useContext(StreamingAssistantMessageIdContext);
  const pages = useContext(PagesContext);
  const latestActionable = row.role === "user" ? latestUserId : latestAssistantId;

  return (
    <PublishPagesContext.Provider value={pages?.get(row.id) ?? null}>
      <ConversationRowLeaf
        isFinalAssistantMessage={isFinalAssistantMessage}
        isLatestMessage={row.id === latestConversationId}
        row={row}
        showAssistantMessageActions={showAssistantMessageActions}
        mobileActionDisplay={row.id === latestActionable ? "inline" : "overflow"}
        streaming={row.role === "assistant" && row.id === streamingId}
      />
    </PublishPagesContext.Provider>
  );
}
