import {
  buildProjectThreadGroups,
  getProjectThreadItemDescendants,
  isBusyThread,
  isUnreadDoneThread,
  type ProjectThreadItem,
  type ThreadComparator,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import { COARSE_POINTER_ROW_HEIGHT_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { EmptyState } from "@cloudroom/shared-ui/empty-state";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useAtomValue } from "jotai";
import { memo, useMemo, useState, type MouseEvent } from "react";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { useChronologicalSectionThreadDnd } from "../SectionThreadDndContext";
import { ghostRowsAtom } from "../sidebarCollapsedAtoms";
import { getSidebarItemKey } from "../sidebarDropPreviewPlacement";
import { getSidebarThreadRowPaddingLeft } from "../sidebarRowClasses";
import {
  DropPreviewRow,
  EMPTY_STATE_TEXT_CLASS,
  ThreadTreeLoadingSkeleton,
} from "./drag-chrome";
import { ThreadTreeItemList } from "./thread-tree-rows";

export type ProjectThreadListState =
  | { status: "loading" }
  | { status: "ready"; threads: ThreadListEntry[]; pinnedCount?: number }
  | { status: "unavailable" };

const DEFAULT_VISIBLE_COUNT = 5;
const EXPAND_STEP_COUNT = 10;
const NO_THREADS: ThreadListEntry[] = [];

const EXPAND_BUTTON_CLASS = cn(
  "cursor-pointer rounded-sm pr-2 text-left text-sm font-normal text-subtle-foreground/70 outline-none transition-colors hover:text-subtle-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
  COARSE_POINTER_ROW_HEIGHT_CLASS,
);

function mustStayVisible(
  item: ProjectThreadItem,
  selectedThreadId: string | undefined,
): boolean {
  for (const thread of getProjectThreadItemDescendants([item])) {
    if (
      thread.id === selectedThreadId ||
      thread.hasPendingInteraction ||
      isBusyThread(thread) ||
      isUnreadDoneThread(thread)
    ) {
      return true;
    }
  }
  return false;
}

function useProgressiveThreadSlice(
  allItems: readonly ProjectThreadItem[],
  enabled: boolean,
  selectedThreadId: string | undefined,
) {
  const [pinnedKeys, setPinnedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [keyboardFocusKey, setKeyboardFocusKey] = useState<string>();

  const { visible, hidden } = useMemo(() => {
    if (!enabled) {
      return { visible: allItems, hidden: [] as ProjectThreadItem[] };
    }
    const shown: ProjectThreadItem[] = [];
    const deferred: ProjectThreadItem[] = [];
    allItems.forEach((item, index) => {
      const key = getSidebarItemKey(item);
      if (
        index < DEFAULT_VISIBLE_COUNT ||
        pinnedKeys.has(key) ||
        mustStayVisible(item, selectedThreadId)
      ) {
        shown.push(item);
      } else {
        deferred.push(item);
      }
    });
    return { visible: shown, hidden: deferred };
  }, [allItems, enabled, pinnedKeys, selectedThreadId]);

  const revealMore = (event: MouseEvent<HTMLButtonElement>) => {
    const chunk = hidden.slice(0, EXPAND_STEP_COUNT);
    const nextKeys = new Set<string>(pinnedKeys);
    for (const item of visible) nextKeys.add(getSidebarItemKey(item));
    for (const item of chunk) nextKeys.add(getSidebarItemKey(item));
    setPinnedKeys(nextKeys);
    const firstNew = chunk[0];
    setKeyboardFocusKey(
      event.detail === 0 && firstNew ? getSidebarItemKey(firstNew) : undefined,
    );
  };

  return { visible, hiddenCount: hidden.length, keyboardFocusKey, revealMore };
}

export function ProjectTreeEmptyNotice({
  state,
}: {
  state: ProjectThreadListState;
}) {
  let message = "No threads";
  if (state.status === "unavailable") {
    message = "Threads unavailable";
  } else if (state.status === "ready" && (state.pinnedCount ?? 0) > 0) {
    message = "All threads pinned";
  }

  return (
    <EmptyState
      message={message}
      icon="MessageSquare"
      className="py-0.5 px-2"
      iconClassName="size-3.5 text-subtle-foreground/50"
      messageClassName={EMPTY_STATE_TEXT_CLASS}
    />
  );
}

export interface ProjectThreadTreeProps {
  projectId?: string;
  dndParentKey?: string;
  rootItems?: readonly ProjectThreadItem[];
  threadListState: ProjectThreadListState;
  progressiveDisclosureEnabled: boolean;
  compareThreads: ThreadComparator;
  selectedThreadId?: string;
  collapsedThreadIds: Set<string>;
  onProjectSelect?: () => void;
  onToggleThreadCollapsed: (threadId: string) => void;
}

export const ProjectThreadTree = memo(function ProjectThreadTree({
  projectId,
  dndParentKey,
  rootItems: prebuiltItems,
  threadListState,
  progressiveDisclosureEnabled,
  compareThreads,
  selectedThreadId,
  collapsedThreadIds,
  onProjectSelect,
  onToggleThreadCollapsed,
}: ProjectThreadTreeProps) {
  const threads =
    threadListState.status === "ready" ? threadListState.threads : NO_THREADS;
  const dnd = useChronologicalSectionThreadDnd();
  const draftIds = usePromptDraftInputThreadIds(threads);
  const ghostSlot = useAtomValue(ghostRowsAtom);
  const ghostRows = ghostSlot?.rows(projectId) ?? null;

  const resolvedItems = useMemo(
    () =>
      prebuiltItems ??
      buildProjectThreadGroups(threads, compareThreads, draftIds),
    [compareThreads, draftIds, prebuiltItems, threads],
  );

  const slice = useProgressiveThreadSlice(
    resolvedItems,
    progressiveDisclosureEnabled,
    selectedThreadId,
  );

  if (threadListState.status === "loading") {
    return <ThreadTreeLoadingSkeleton />;
  }

  if (slice.visible.length === 0) {
    return ghostRows ?? <ProjectTreeEmptyNotice state={threadListState} />;
  }

  const activeDnd = dndParentKey !== undefined ? dnd : null;
  const dropPreview = activeDnd?.dropPreview ?? null;
  const beforePreviewKey =
    dropPreview && dropPreview.parentKey === dndParentKey
      ? dropPreview.beforeItemKey
      : null;
  const showTailPreview =
    activeDnd !== null &&
    activeDnd.dragOverParentKey === dndParentKey &&
    beforePreviewKey === null;

  return (
    <>
      <ThreadTreeItemList
        items={slice.visible}
        focusItemKey={slice.keyboardFocusKey}
        sectionDnd={activeDnd}
        previewBeforeKey={beforePreviewKey}
        projectId={projectId}
        sortableParentKey={projectId}
        selectedThreadId={selectedThreadId}
        collapsedThreadIds={collapsedThreadIds}
        onProjectSelect={onProjectSelect}
        onToggleThreadCollapsed={onToggleThreadCollapsed}
      />
      {activeDnd ? (
        <DropPreviewRow visible={showTailPreview} depth={0} />
      ) : null}
      {slice.hiddenCount > 0 ? (
        <button
          type="button"
          onClick={slice.revealMore}
          className={EXPAND_BUTTON_CLASS}
          style={{ marginLeft: getSidebarThreadRowPaddingLeft(0) }}
        >
          Show more
        </button>
      ) : null}
      {ghostRows}
    </>
  );
});
