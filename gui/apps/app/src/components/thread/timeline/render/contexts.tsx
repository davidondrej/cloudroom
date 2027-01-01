import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import type { ThreadOriginKind } from "@cloudroom/domain";
import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import type { ThreadConversationOutlineResponse, TimelineRow } from "@cloudroom/server-contract";
import { buildTimelineViewRows, createTimelineViewRowsCache, type ThreadTimelineViewRow } from "@cloudroom/thread-view";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { threadConversationOutlineQueryKey } from "@/hooks/queries/query-keys";
import { fetchThreadConversationOutline } from "@/hooks/queries/thread-queries";
import type { PluginMessageActionSlot } from "@/lib/plugins/slots";
import type {
  ThreadTimelineAddToChatHandler, ThreadTimelineConsumerMessageAction, ThreadTimelineEditMessageHandler,
  ThreadTimelineForkMessageHandler, ThreadTimelineImageViewSrcResolver, ThreadTimelineInlineMessageEditor,
  ThreadTimelineLinkHandler, ThreadTimelineLocalFileLinkHandler, ThreadTimelineOpenPluginPanelHandler,
  ThreadTimelineSendToMainMessageHandler, UserAttachmentImageSrcResolver,
} from "../model/timeline-contracts.js";
import type { MessageProseSelection } from "../prose/selection-geometry.js";
import { collectSearchedMessageAncestorRowIds, readSearchMessageTarget } from "../scroll/search-jump.js";
import type { TimelineTitleActionResolver, TimelineTitleLinkResolver } from "../work/row-chrome.js";
import { getSharedTimelineViewRowsCache, type findPages, type GetTimelineViewRows } from "./projection.js";

/** Returns the number at once when known, else a promise from the server outline. */
export type ResolveMessageNumber = (rowId: string) => number | null | Promise<number | null>;

export interface TimelineRendererStaticContextValue {
  canSpawnChild: boolean;
  getViewRows: GetTimelineViewRows;
  resolveMessageNumber: ResolveMessageNumber;
  onForkMessage?: ThreadTimelineForkMessageHandler;
  onEditMessage?: ThreadTimelineEditMessageHandler;
  inlineMessageEditor?: ThreadTimelineInlineMessageEditor;
  onMessageAddToChat?: ThreadTimelineAddToChatHandler;
  onSendToMainMessage?: ThreadTimelineSendToMainMessageHandler;
  onSelectionAddToChat?: ThreadTimelineAddToChatHandler;
  pluginMessageActions: readonly PluginMessageActionSlot[];
  consumerMessageActions: readonly ThreadTimelineConsumerMessageAction[];
  reportProseSelection?: (rowId: string, selection: MessageProseSelection | null, message: ThreadChatMessageReference) => void;
  threadOriginKind: ThreadOriginKind | null;
  onOpenLink?: ThreadTimelineLinkHandler;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  onOpenPluginPanel?: ThreadTimelineOpenPluginPanelHandler;
  onTitleAction?: TimelineTitleActionResolver;
  projectId?: string;
  resolveImageViewSrc?: ThreadTimelineImageViewSrcResolver;
  resolveMentionLink?: PromptMentionLinkResolver;
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  resolveUserAttachmentImageSrc?: UserAttachmentImageSrcResolver;
  threadId?: string;
  workspaceRootPath?: string;
}

export interface TimelineTurnStateContextValue {
  initialAutoExpandedRowIds: ReadonlySet<string>;
  liveAutoExpandedRowIds: ReadonlySet<string>;
  terminalAutoExpandedRowIds: ReadonlySet<string>;
}

export const EMPTY_ROW_ID_SET: ReadonlySet<string> = new Set();
export const EMPTY_CONSUMER_MESSAGE_ACTIONS: readonly ThreadTimelineConsumerMessageAction[] = [];

export const TimelineRendererStaticContext = createContext<TimelineRendererStaticContextValue | null>(null);
export const TimelineTurnStateContext = createContext<TimelineTurnStateContextValue | null>(null);
export const LatestActionableAssistantMessageIdContext = createContext<string | null>(null);
export const LatestActionableUserMessageIdContext = createContext<string | null>(null);
export const LatestConversationRowIdContext = createContext<string | null>(null);
export const StreamingAssistantMessageIdContext = createContext<string | null>(null);
export const CommandWaitingContext = createContext(false);
export const PagesContext = createContext<ReturnType<typeof findPages> | null>(null);
export const TimelineSearchExpansionContext = createContext<ReadonlySet<string>>(EMPTY_ROW_ID_SET);
export const TimelineWindowingEnabledContext = createContext(false);

export function useTimelineRendererStaticContext(): TimelineRendererStaticContextValue {
  const ctx = useContext(TimelineRendererStaticContext);
  if (!ctx) throw new Error("Thread timeline renderer context is missing");
  return ctx;
}

export function useTimelineTurnStateContext(): TimelineTurnStateContextValue {
  const ctx = useContext(TimelineTurnStateContext);
  if (!ctx) throw new Error("Thread timeline turn-state context is missing");
  return ctx;
}

export function useStableReadonlySet(next: ReadonlySet<string>): ReadonlySet<string> {
  const [kept, setKept] = useState(next);
  if (kept !== next && (kept.size !== next.size || [...kept].some((v) => !next.has(v)))) {
    setKept(next);
    return next;
  }
  return kept;
}

export function useTimelineViewRowsCache(threadId: string | undefined): GetTimelineViewRows {
  const localRef = useRef<ReturnType<typeof createTimelineViewRowsCache> | null>(null);
  return useCallback<GetTimelineViewRows>(
    (rawRows, options) => {
      let cache = threadId !== undefined ? getSharedTimelineViewRowsCache(threadId) : localRef.current;
      if (!cache) {
        cache = createTimelineViewRowsCache();
        localRef.current = cache;
      }
      return buildTimelineViewRows(rawRows, { ...options, cache });
    },
    [threadId],
  );
}

const outlineIndex = (outline: ThreadConversationOutlineResponse, rowId: string): number | null => {
  const idx = outline.items.findIndex((item) => item.id === rowId);
  return idx === -1 ? null : idx + 1;
};

/**
 * Numbers top-level user and agent messages from 1, like the server outline.
 * Asks the outline when older messages are not loaded yet.
 */
export function useMessageNumberResolver({
  hasOlderTimelineRows,
  threadId,
  timelineRows,
}: {
  hasOlderTimelineRows: boolean;
  threadId: string | undefined;
  timelineRows: readonly TimelineRow[];
}): ResolveMessageNumber {
  const queryClient = useQueryClient();
  const snapRef = useRef({ hasOlderTimelineRows, threadId, timelineRows });
  useLayoutEffect(() => {
    snapRef.current = { hasOlderTimelineRows, threadId, timelineRows };
  });

  return useCallback(
    (rowId) => {
      const { hasOlderTimelineRows: hasOlder, threadId: tid, timelineRows: list } = snapRef.current;
      if (!hasOlder || tid === undefined) {
        const idx = list.filter((r) => r.kind === "conversation").findIndex((r) => r.id === rowId);
        return idx === -1 ? null : idx + 1;
      }
      // Numbers of existing messages never change, so any cached outline that has the row is good.
      const cached = queryClient.getQueryData<ThreadConversationOutlineResponse>(threadConversationOutlineQueryKey(tid));
      const hit = cached ? outlineIndex(cached, rowId) : null;
      if (hit !== null) return hit;

      return fetchThreadConversationOutline(queryClient, tid)
        .then((o) => outlineIndex(o, rowId) ?? fetchThreadConversationOutline(queryClient, tid, 0).then((f) => outlineIndex(f, rowId)))
        .catch(() => null);
    },
    [queryClient],
  );
}

export function addMessageToChatHandler(
  handler: ThreadTimelineAddToChatHandler | undefined,
  rowId: string,
  resolveMessageNumber: ResolveMessageNumber,
): ThreadTimelineAddToChatHandler | undefined {
  if (!handler) return undefined;
  return (text, attachments) => {
    const num = resolveMessageNumber(rowId);
    handler(text, attachments, num instanceof Promise ? { messageNumber: null, pendingMessageNumber: num } : { messageNumber: num });
  };
}

export function useTimelineSearchExpansionRowIds(rows: readonly ThreadTimelineViewRow[]): ReadonlySet<string> {
  const inherited = useContext(TimelineSearchExpansionContext);
  const { threadId } = useTimelineRendererStaticContext();
  const location = useLocation();
  return useMemo(() => {
    const target = readSearchMessageTarget(location.state);
    if (!target || (threadId !== undefined && target.threadId && target.threadId !== threadId)) return inherited;
    const local = collectSearchedMessageAncestorRowIds(rows, target.seq);
    return local.size === 0 ? inherited : new Set([...inherited, ...local]);
  }, [inherited, location.state, rows, threadId]);
}
