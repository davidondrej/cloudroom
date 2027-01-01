import type { PromptDraftAttachment } from "@cloudroom/client-core";
import type { PromptInput } from "@cloudroom/domain";
import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link.js";
import type {
  MarkdownPreviewLocalFileLink,
  MarkdownPreviewLocalFileLinkHandler,
} from "@/components/ui/markdown-local-file-link.js";
import type { MarkdownMessageDirectiveOpenThreadPanel } from "@/components/ui/markdown-message-directives";

export type ThreadTimelineLocalFileLink = MarkdownPreviewLocalFileLink;
export type ThreadTimelineLocalFileLinkHandler =
  MarkdownPreviewLocalFileLinkHandler;
export type ThreadTimelineLinkHandler = MarkdownPreviewLinkHandler;
export type ThreadTimelineOpenPluginPanelHandler =
  MarkdownMessageDirectiveOpenThreadPanel;

/** Set when the text comes from a chat message; `messageNumber` counts user and agent messages from 1. */
export interface ThreadTimelineAddToChatSource {
  messageNumber: number | null;
  /** Set when the number isn't known yet; the label gets it when this resolves. */
  pendingMessageNumber?: Promise<number | null>;
}

export type ThreadTimelineAddToChatHandler = (
  text: string,
  attachments?: readonly PromptDraftAttachment[],
  source?: ThreadTimelineAddToChatSource,
) => void;

export type ThreadTimelineForkMessageHandler = (target: {
  sourceSeqEnd: number;
  context?: { text: string } & ThreadTimelineAddToChatSource;
}) => void;

export interface ThreadTimelineEditMessageTarget {
  messageId: string;
  expectedRequestSequence: number;
  input: PromptInput[];
}

export type ThreadTimelineEditMessageHandler = (
  target: ThreadTimelineEditMessageTarget,
) => void;

export interface ThreadTimelineInlineMessageEditor {
  messageId: string;
  onHostElementChange: (element: HTMLDivElement | null) => void;
}

export interface ThreadTimelineSendToMainMessageTarget {
  messageText: string;
}

export type ThreadTimelineSendToMainMessageHandler = (
  target: ThreadTimelineSendToMainMessageTarget,
) => void;

export interface ThreadTimelinePluginMessageAction {
  key: string;
  pluginId: string | null;
  icon: string | null;
  label: string;
  onSelect: () => void;
}

export interface ThreadTimelineConsumerMessageAction {
  id: string;
  pluginId: string | null;
  icon: string | null;
  label: string;
  roles?: readonly ("user" | "assistant")[];
  run(message: ThreadChatMessageReference): void | Promise<void>;
}

export type ThreadTimelineUnreadDividerPlacement =
  | { kind: "after-cutoff"; cutoffAt: number }
  | { kind: "before-first" };

export type UserAttachmentImageSrcResolver = (
  pathOrUrl: string,
  projectId?: string,
) => string;

export interface ThreadTimelineImageViewSrcTarget {
  path: string;
  threadId: string;
}

export type ThreadTimelineImageViewSrcResolver = (
  target: ThreadTimelineImageViewSrcTarget,
) => string;

export function touchLruEntry<K, V>(
  store: Map<K, V>,
  key: K,
  value: V,
  limit: number,
): void {
  store.delete(key);
  store.set(key, value);
  while (store.size > limit) {
    const first = store.keys().next();
    if (first.done) break;
    store.delete(first.value);
  }
}
