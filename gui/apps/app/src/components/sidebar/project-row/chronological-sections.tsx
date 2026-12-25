import {
  buildSectionThreadList,
  buildSidebarEntitySectionId,
  CHRONOLOGICAL_CONTAINER_ID,
  getCollapsedChildActivity,
  getProjectThreadItemDescendants,
  getSidebarDndItemId,
  type NeighborReorderRequest,
  type ProjectThreadItem,
  type ProjectThreadNode,
  type SidebarSectionDefinition,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import { EmptyState } from "@cloudroom/shared-ui/empty-state";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { DndContext } from "@dnd-kit/core";
import { memo, useCallback, useMemo, type ReactNode } from "react";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { reuseSameItems, useStableValue } from "@/hooks/useStableValue";
import { SortableContext, verticalListSortingStrategy } from "@/lib/sortable";
import {
  renderBuiltInSidebarSection,
  type BuiltInSidebarSectionOptions,
  type BuiltInSidebarSectionOptionsById,
} from "../BuiltInSidebarSection";
import { SectionThreadDndProvider } from "../SectionThreadDndContext";
import type {
  CollapsibleSidebarSectionId,
  SidebarSectionId,
} from "../sidebarCollapsedAtoms";
import { SidebarSectionOrderList } from "../SidebarSectionOrderList";
import type { SidebarSectionComparator } from "../sidebarSectionSort";
import { useRenderedSectionThreadDnd } from "../useRenderedSectionThreadDnd";
import {
  PINNED_THREAD_PARENT_KEY,
  useSectionThreadDnd,
  type SectionThreadDndState,
} from "../useSectionThreadDnd";
import {
  DroppableThreadContainer,
  DropPreviewRow,
  EMPTY_STATE_TEXT_CLASS,
  SectionThreadDragOverlayPortal,
  ThreadTreeLoadingSkeleton,
} from "./drag-chrome";
import type { ProjectThreadListState } from "./project-thread-tree";
import { ThreadTreeItemList } from "./thread-tree-rows";

const EMPTY_THREADS: ThreadListEntry[] = [];
const EMPTY_PINNED_NODES: readonly ProjectThreadNode[] = [];
const EMPTY_SECTIONS: readonly SidebarSectionDefinition[] = [];

interface BuiltInSectionControls {
  collapsedSectionIds: ReadonlySet<CollapsibleSidebarSectionId>;
  onToggleCollapsed: (id: CollapsibleSidebarSectionId) => void;
  pinned: BuiltInSidebarSectionOptions;
  threads: Omit<BuiltInSidebarSectionOptions, "content">;
}

export interface ChronologicalSectionThreadSectionsProps {
  threadListState: ProjectThreadListState;
  compareThreadsForSection: SidebarSectionComparator;
  sections?: readonly SidebarSectionDefinition[];
  selectedThreadId?: string;
  collapsedThreadIds: Set<string>;
  onProjectSelect?: () => void;
  onCreateThreadInSection?: (sectionId: string) => void;
  onRenameSection?: (section: SidebarSectionDefinition) => void;
  onRemoveSection?: (section: SidebarSectionDefinition) => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  builtInSections: BuiltInSectionControls;
  topLevelSectionOrder: readonly SidebarSectionId[];
  onTopLevelSectionOrderChange: (order: SidebarSectionId[]) => void;
  pinnedReorderPending: boolean;
  pinnedRootNodes?: readonly ProjectThreadNode[];
  pinnedThreads: readonly ThreadListEntry[];
  onReorderPinnedThread: (
    request: NeighborReorderRequest,
    callbacks: { onSettled: () => void },
  ) => void;
}

function LooseThreadsSurface(props: {
  status: ProjectThreadListState["status"];
  looseItems: readonly ProjectThreadItem[];
  looseItemIds: readonly string[];
  dnd: SectionThreadDndState | null;
  showEndPreview: boolean;
  renderItems: (items: readonly ProjectThreadItem[]) => ReactNode;
}) {
  const { status, looseItems, looseItemIds, dnd, showEndPreview, renderItems } =
    props;
  // A new `items` array changes dnd-kit's context and redraws every sortable row.
  const sortableIds = useMemo(() => [...looseItemIds], [looseItemIds]);

  const emptyMessage =
    status === "unavailable" ? "Threads unavailable" : "No threads";
  const emptyView = (
    <EmptyState
      message={emptyMessage}
      icon="MessageSquare"
      className="py-0.5 px-2"
      iconClassName="size-3.5 text-subtle-foreground/50"
      messageClassName={EMPTY_STATE_TEXT_CLASS}
    />
  );

  let inner: ReactNode;
  if (status === "loading") {
    inner = <ThreadTreeLoadingSkeleton />;
  } else if (looseItems.length > 0) {
    inner = (
      <SortableContext
        items={sortableIds}
        strategy={verticalListSortingStrategy}
      >
        {renderItems(looseItems)}
      </SortableContext>
    );
  } else if (dnd) {
    inner = (
      <div className="grid">
        <div
          className={cn(
            "col-start-1 row-start-1 transition-opacity duration-150 ease-out",
            showEndPreview ? "opacity-0" : "opacity-100",
          )}
        >
          {emptyView}
        </div>
        <div className="col-start-1 row-start-1">
          <DropPreviewRow depth={0} visible={showEndPreview} />
        </div>
      </div>
    );
  } else {
    inner = emptyView;
  }

  if (!dnd) return inner;

  return (
    <DroppableThreadContainer
      sectionDnd={dnd}
      parentKey={CHRONOLOGICAL_CONTAINER_ID}
    >
      {inner}
      {looseItems.length > 0 ? (
        <DropPreviewRow visible={showEndPreview} depth={0} />
      ) : null}
    </DroppableThreadContainer>
  );
}

function partitionRootItems(items: readonly ProjectThreadItem[]) {
  const sectionBySidebarId = new Map<SidebarSectionId, ProjectThreadItem>();
  const looseItems: ProjectThreadItem[] = [];
  let sectionCount = 0;

  for (const item of items) {
    if (item.kind === "section") {
      sectionCount += 1;
      sectionBySidebarId.set(
        buildSidebarEntitySectionId("section", item.group.id),
        item,
      );
    } else {
      looseItems.push(item);
    }
  }

  return { sectionBySidebarId, looseItems, sectionCount };
}

export const ChronologicalSectionThreadSections = memo(
  function ChronologicalSectionThreadSections({
    threadListState,
    compareThreadsForSection,
    sections = EMPTY_SECTIONS,
    selectedThreadId,
    collapsedThreadIds,
    onProjectSelect,
    onCreateThreadInSection,
    onRenameSection,
    onRemoveSection,
    onToggleThreadCollapsed,
    builtInSections,
    topLevelSectionOrder,
    onTopLevelSectionOrderChange,
    pinnedReorderPending,
    pinnedRootNodes = EMPTY_PINNED_NODES,
    pinnedThreads,
    onReorderPinnedThread,
  }: ChronologicalSectionThreadSectionsProps) {
    const readyThreads =
      threadListState.status === "ready"
        ? threadListState.threads
        : EMPTY_THREADS;
    const draftIds = usePromptDraftInputThreadIds(readyThreads);

    const expandThread = useCallback(
      (threadId: string) => {
        if (collapsedThreadIds.has(threadId)) {
          onToggleThreadCollapsed(threadId);
        }
      },
      [collapsedThreadIds, onToggleThreadCollapsed],
    );

    const rootItems = useMemo(
      () =>
        buildSectionThreadList(
          readyThreads,
          compareThreadsForSection("threads"),
          sections,
          draftIds,
          (sectionId) =>
            compareThreadsForSection(
              buildSidebarEntitySectionId("section", sectionId),
            ),
        ),
      [compareThreadsForSection, draftIds, readyThreads, sections],
    );

    const { sectionBySidebarId, looseItems, sectionCount } = useMemo(
      () => partitionRootItems(rootItems),
      [rootItems],
    );

    const baseDnd = useSectionThreadDnd({
      containerId: CHRONOLOGICAL_CONTAINER_ID,
      enabled: topLevelSectionOrder.length > 1 || sectionCount > 0,
      rootItems,
      topLevelSectionOrder,
      onTopLevelSectionOrderChange,
      onExpandThread: expandThread,
      pinnedReorderPending,
      pinnedThreads,
      pinnedRootNodes,
      onReorderPinnedThread,
    });

    const projectedDnd = useRenderedSectionThreadDnd({
      compareThreadsForSection,
      draftThreadIds: draftIds,
      pinnedRootNodes,
      pinnedThreads,
      rootItems,
      sectionDnd: baseDnd,
      sections,
      threads: readyThreads,
    });

    const looseIds = useStableValue(
      looseItems.map(getSidebarDndItemId),
      reuseSameItems,
    );
    const looseDescendants = useMemo(
      () => getProjectThreadItemDescendants(looseItems),
      [looseItems],
    );

    const previewBeforeKey =
      projectedDnd?.dropPreview?.parentKey === CHRONOLOGICAL_CONTAINER_ID
        ? projectedDnd.dropPreview.beforeItemKey
        : null;
    const showLooseTail =
      projectedDnd?.dragOverParentKey === CHRONOLOGICAL_CONTAINER_ID &&
      previewBeforeKey === null;

    const renderItemList = (items: readonly ProjectThreadItem[]) => (
      <ThreadTreeItemList
        items={items}
        sectionDnd={projectedDnd}
        previewBeforeKey={previewBeforeKey}
        selectedThreadId={selectedThreadId}
        collapsedThreadIds={collapsedThreadIds}
        onProjectSelect={onProjectSelect}
        onToggleThreadCollapsed={onToggleThreadCollapsed}
        onCreateThreadInSection={onCreateThreadInSection}
        onRenameSection={onRenameSection}
        onRemoveSection={onRemoveSection}
      />
    );

    const builtInConfigs: BuiltInSidebarSectionOptionsById = {
      pinned: {
        ...builtInSections.pinned,
        isDropTargetActive:
          projectedDnd?.dragOverParentKey === PINNED_THREAD_PARENT_KEY,
      },
      threads: {
        ...builtInSections.threads,
        activity: getCollapsedChildActivity(looseDescendants, draftIds),
        collapsedThreads: looseDescendants,
        content: (
          <LooseThreadsSurface
            status={threadListState.status}
            looseItems={looseItems}
            looseItemIds={looseIds}
            dnd={projectedDnd}
            showEndPreview={showLooseTail}
            renderItems={renderItemList}
          />
        ),
      },
    };

    const showPinned = topLevelSectionOrder.includes("pinned");
    const reorderLocked = topLevelSectionOrder.length < 2;

    const sectionList = (
      <SidebarSectionOrderList order={topLevelSectionOrder}>
        {(sectionId) => {
          const builtIn = renderBuiltInSidebarSection({
            sectionId,
            sections: builtInConfigs,
            disabled: reorderLocked,
            collapsedSectionIds: builtInSections.collapsedSectionIds,
            onToggleCollapsed: builtInSections.onToggleCollapsed,
            consumeClickSuppression: projectedDnd?.consumeClickSuppression,
            showPinnedSection: showPinned,
          });
          if (builtIn !== undefined) {
            return <div key={sectionId}>{builtIn}</div>;
          }
          const custom = sectionBySidebarId.get(sectionId);
          return custom ? (
            <div key={sectionId}>{renderItemList([custom])}</div>
          ) : null;
        }}
      </SidebarSectionOrderList>
    );

    if (!baseDnd) {
      return sectionList;
    }

    return (
      <div data-sidebar-dnd-root="" className="contents">
        <DndContext {...baseDnd.dndContextProps}>
          <SectionThreadDndProvider value={projectedDnd}>
            {sectionList}
            <SectionThreadDragOverlayPortal
              activeThread={baseDnd.activeThread}
            />
          </SectionThreadDndProvider>
        </DndContext>
      </div>
    );
  },
);
