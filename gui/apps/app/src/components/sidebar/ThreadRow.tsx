import { useQuery } from "@tanstack/react-query";
import { memo } from "react";
import { useThreadCreditBurn } from "@/hooks/queries/cloudroom-queries";
import { threadPendingInteractionsQueryKey } from "@/hooks/queries/query-keys";
import { REALTIME_OWNED_NO_FOCUS_QUERY_POLICY } from "@/hooks/queries/query-policies";
import { sdk } from "@/lib/net/sdk";
import { ChildProgressGrid, useHiddenChildCells } from "./ChildProgressGrid";
import { getSidebarThreadRowPaddingLeft } from "./sidebarRowClasses";
import {
  resetSidebarTitleDoubleClickForTest,
  type CreditBurnSummary,
} from "./thread-row/row-interactions";
import {
  CollapsedThreadStatusGlyph,
  findHardwareWaitingDescriptor,
  ThreadStatusGlyph,
} from "./thread-row/status-glyphs";
import {
  ThreadRowView,
  type ThreadRowOptions,
  type ThreadRowProps,
} from "./thread-row/ThreadRowView";

export {
  CollapsedThreadStatusGlyph,
  ThreadStatusGlyph,
  resetSidebarTitleDoubleClickForTest,
  type ThreadRowOptions,
};

// Only rows with a pending card fetch it, to check for a GPU or resize card. A plain query, like useChildThreadPendingAttention:
// the thread list's interactions-changed message keeps it fresh, and no thread-detail subscription tells the server the thread is open.
function PendingInteractionThreadRow(
  props: ThreadRowProps & { burn: CreditBurnSummary | null },
) {
  const { id: threadId } = props.thread;
  const { data } = useQuery({
    queryKey: threadPendingInteractionsQueryKey(threadId),
    queryFn: ({ signal }) =>
      sdk.threads.interactions.list({ threadId, signal }),
    refetchOnMount: true,
    ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
  });

  return (
    <ThreadRowView {...props} waiting={findHardwareWaitingDescriptor(data)} />
  );
}

function ThreadRowContainer(props: ThreadRowProps) {
  const hiddenCells = useHiddenChildCells(props.thread);
  // Only top threads: subagents' burn shows on their parent's row.
  const burn = useThreadCreditBurn(
    props.thread.id,
    !props.thread.parentThreadId,
  );
  // The open thread shows its own card, so its row stays normal (docs/scopes/sidebar.md).
  const needsPendingQuery =
    props.thread.hasPendingInteraction && !props.isActive;

  const row = needsPendingQuery ? (
    <PendingInteractionThreadRow {...props} burn={burn} />
  ) : (
    <ThreadRowView {...props} waiting={null} burn={burn} />
  );

  if (!hiddenCells) {
    return row;
  }

  return (
    <div>
      {row}
      <ChildProgressGrid
        cells={hiddenCells}
        paddingLeft={getSidebarThreadRowPaddingLeft(props.options.depth) + 22}
      />
    </div>
  );
}

export const ThreadRow = memo(ThreadRowContainer);
