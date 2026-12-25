import {
  collectProjectThreadItemNavigationEntries,
  countProjectThreadItemRows,
  projectThreadItemContainsThread,
  type NeighborReorderRequest,
  type ProjectThreadItem,
  type ProjectThreadItemRowCountContext,
  type ProjectThreadNode,
} from "@cloudroom/client-core";
import { DndContext, useDroppable, type DragStartEvent } from "@dnd-kit/core";
import { useAtomValue } from "jotai";
import {
  Fragment,
  memo,
  useCallback,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { SortableContext, verticalListSortingStrategy } from "@/lib/sortable";
import {
  DropPreviewRow,
  getDragGhostStyle,
  ThreadTreeNodeRow,
} from "../ProjectRow";
import { useChronologicalSectionThreadDnd } from "../SectionThreadDndContext";
import { sidebarCollapsedThreadSectionsAtom } from "../sidebarCollapsedAtoms";
import {
  addItemKeyRange,
  SELECTED_NEIGHBORHOOD_RADIUS,
  SidebarWindowedItems,
} from "../SidebarWindowedItems";
import {
  useSidebarSortable,
  type SidebarSortableDragBindings,
} from "../sortableMotion";
import {
  useNeighborReorderSortable,
  type UseNeighborReorderSortableArgs,
} from "../useNeighborReorderSortable";
import {
  PINNED_THREAD_PARENT_KEY,
  type SectionThreadDndState,
} from "../useSectionThreadDnd";
import { useSidebarReorderDnd } from "../useSidebarReorderDnd";

const PINNED_HEAD_SLOTS = 9;
const PINNED_TAIL_SLOTS = 15;

export interface PinnedThreadTreeProps {
  rootNodes: readonly ProjectThreadNode[];
  selectedThreadId?: string;
  collapsedThreadIds: Set<string>;
  onProjectSelect?: () => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  isPinnedReorderPending?: boolean;
  onReorderPinnedRoot?: (
    request: NeighborReorderRequest,
    callbacks: { onSettled: () => void },
  ) => void;
}

interface PinnedRowSharedProps {
  collapsedThreadIds: Set<string>;
  consumeClickSuppression?: () => boolean;
  dragBindings?: SidebarSortableDragBindings;
  node: ProjectThreadNode;
  onProjectSelect?: () => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  sectionDnd?: SectionThreadDndState | null;
  selectedThreadId?: string;
  sortableRef?: (element: HTMLDivElement | null) => void;
  sortableStyle?: CSSProperties;
}

function getNodeId(node: ProjectThreadNode): string {
  return node.thread.id;
}

function filterSelectedForSubtree(
  node: ProjectThreadNode,
  selectedThreadId: string | undefined,
): string | undefined {
  if (!selectedThreadId) return undefined;
  return projectThreadItemContainsThread(
    { kind: "thread", node },
    selectedThreadId,
  )
    ? selectedThreadId
    : undefined;
}

function reorderNodesToMatchIds(
  nodes: readonly ProjectThreadNode[],
  orderedIds: readonly string[],
): readonly ProjectThreadNode[] {
  const index = new Map(nodes.map((node) => [getNodeId(node), node]));
  const ordered: ProjectThreadNode[] = [];
  for (const id of orderedIds) {
    const found = index.get(id);
    if (!found) return nodes;
    ordered.push(found);
  }
  return ordered;
}

const PlainPinnedRow = memo(function PlainPinnedRow(
  props: PinnedRowSharedProps,
) {
  return (
    <ThreadTreeNodeRow
      projectId={props.node.thread.projectId}
      node={props.node}
      sectionDnd={props.sectionDnd}
      selectedThreadId={props.selectedThreadId}
      collapsedThreadIds={props.collapsedThreadIds}
      onProjectSelect={props.onProjectSelect}
      onToggleThreadCollapsed={props.onToggleThreadCollapsed}
      consumeClickSuppression={props.consumeClickSuppression}
      dragBindings={props.dragBindings}
      sortableRef={props.sortableRef}
      sortableStyle={props.sortableStyle}
    />
  );
});

const DraggablePinnedRow = memo(function DraggablePinnedRow({
  disabled,
  displace = true,
  node,
  ...rest
}: Omit<
  PinnedRowSharedProps,
  "dragBindings" | "sortableRef" | "sortableStyle"
> & {
  disabled: boolean;
  displace?: boolean;
}) {
  const id = getNodeId(node);
  const sortable = useSidebarSortable({ id, disabled, displace });
  const ghosted = rest.sectionDnd?.activeThread?.id === id;

  return (
    <PlainPinnedRow
      {...rest}
      node={node}
      dragBindings={sortable.dragBindings}
      sortableRef={sortable.setNodeRef}
      sortableStyle={
        ghosted ? getDragGhostStyle(sortable.style) : sortable.style
      }
    />
  );
});

export const PinnedThreadTree = memo(function PinnedThreadTree({
  rootNodes,
  selectedThreadId,
  collapsedThreadIds,
  onProjectSelect,
  onToggleThreadCollapsed,
  isPinnedReorderPending = false,
  onReorderPinnedRoot,
}: PinnedThreadTreeProps) {
  const sectionDnd = useChronologicalSectionThreadDnd();
  const [standaloneDragId, setStandaloneDragId] = useState<string | null>(null);

  const forwardReorder = useCallback<
    UseNeighborReorderSortableArgs<ProjectThreadNode>["onReorder"]
  >(
    (request, callbacks) => {
      onReorderPinnedRoot?.(request, callbacks);
    },
    [onReorderPinnedRoot],
  );

  const standaloneDisabled =
    isPinnedReorderPending || !onReorderPinnedRoot || rootNodes.length < 2;

  const standaloneSortable = useNeighborReorderSortable({
    disabled: sectionDnd !== null || standaloneDisabled,
    getId: getNodeId,
    items: rootNodes,
    onReorder: forwardReorder,
  });

  const onLocalStart = useCallback((event: DragStartEvent) => {
    setStandaloneDragId(String(event.active.id));
  }, []);
  const onLocalCancel = useCallback(() => {
    setStandaloneDragId(null);
  }, []);
  const onLocalEnd = useCallback(
    (event: Parameters<typeof standaloneSortable.handleDragEnd>[0]) => {
      setStandaloneDragId(null);
      standaloneSortable.handleDragEnd(event);
    },
    [standaloneSortable],
  );

  const localDnd = useSidebarReorderDnd({
    onDragStart: onLocalStart,
    onDragCancel: onLocalCancel,
    onDragEnd: onLocalEnd,
  });

  const visibleNodes = useMemo(
    () =>
      sectionDnd
        ? reorderNodesToMatchIds(rootNodes, sectionDnd.pinnedItemIds)
        : standaloneSortable.renderedItems,
    [rootNodes, sectionDnd, standaloneSortable.renderedItems],
  );

  const visibleItems = useMemo<readonly ProjectThreadItem[]>(
    () => visibleNodes.map((node) => ({ kind: "thread", node })),
    [visibleNodes],
  );
  const visibleKeys = useMemo(
    () => visibleNodes.map(getNodeId),
    [visibleNodes],
  );

  const collapsedSections = useAtomValue(sidebarCollapsedThreadSectionsAtom);
  const rowCountContext = useMemo<ProjectThreadItemRowCountContext>(
    () => ({
      collapsedThreadIds,
      collapsedSectionKeys: new Set(collapsedSections),
    }),
    [collapsedSections, collapsedThreadIds],
  );

  const estimateRows = useCallback(
    (index: number) => {
      const item = visibleItems[index];
      return item ? countProjectThreadItemRows(item, rowCountContext) : 1;
    },
    [rowCountContext, visibleItems],
  );

  const getNavigationEntries = useCallback(
    (index: number) => {
      const item = visibleItems[index];
      return item
        ? collectProjectThreadItemNavigationEntries(item, rowCountContext)
        : [];
    },
    [rowCountContext, visibleItems],
  );

  const activeDragId = sectionDnd?.activeThread?.id ?? standaloneDragId;
  const alwaysMountedKeys = useMemo(() => {
    const keep = new Set<string>();
    addItemKeyRange(keep, visibleKeys, 0, PINNED_HEAD_SLOTS);
    addItemKeyRange(
      keep,
      visibleKeys,
      visibleKeys.length - PINNED_TAIL_SLOTS,
      visibleKeys.length,
    );
    if (selectedThreadId) {
      const idx = visibleItems.findIndex((item) =>
        projectThreadItemContainsThread(item, selectedThreadId),
      );
      if (idx !== -1) {
        addItemKeyRange(
          keep,
          visibleKeys,
          idx - SELECTED_NEIGHBORHOOD_RADIUS,
          idx + SELECTED_NEIGHBORHOOD_RADIUS + 1,
        );
      }
    }
    if (activeDragId) {
      keep.add(activeDragId);
    }
    return keep;
  }, [activeDragId, selectedThreadId, visibleItems, visibleKeys]);

  const { setNodeRef: setDropContainerRef } = useDroppable({
    id: PINNED_THREAD_PARENT_KEY,
    disabled: sectionDnd === null,
  });

  const sectionPinnedIds = sectionDnd?.pinnedItemIds;
  const sortableItemIds = useMemo(
    () =>
      sectionDnd ? [...(sectionPinnedIds ?? [])] : standaloneSortable.itemIds,
    [sectionDnd, sectionPinnedIds, standaloneSortable.itemIds],
  );

  if (standaloneSortable.renderedItems.length === 0) {
    return null;
  }

  const inlinePreviewBeforeKey =
    sectionDnd?.dropPreview?.parentKey === PINNED_THREAD_PARENT_KEY
      ? sectionDnd.dropPreview.beforeItemKey
      : null;

  const renderWindowedSortableList = (isSectionMode: boolean) => (
    <SortableContext
      items={sortableItemIds}
      strategy={verticalListSortingStrategy}
    >
      <SidebarWindowedItems
        itemKeys={visibleKeys}
        estimateRows={estimateRows}
        getNavigationEntries={getNavigationEntries}
        alwaysMountedKeys={alwaysMountedKeys}
        renderItem={(index) => {
          const node = visibleNodes[index];
          if (!node) return null;
          const id = getNodeId(node);
          return (
            <Fragment key={id}>
              {isSectionMode && inlinePreviewBeforeKey === `thread:${id}` ? (
                <DropPreviewRow depth={0} />
              ) : null}
              <DraggablePinnedRow
                node={node}
                disabled={isSectionMode ? false : standaloneDisabled}
                displace={!isSectionMode}
                sectionDnd={isSectionMode ? sectionDnd : undefined}
                selectedThreadId={filterSelectedForSubtree(
                  node,
                  selectedThreadId,
                )}
                collapsedThreadIds={collapsedThreadIds}
                onProjectSelect={onProjectSelect}
                onToggleThreadCollapsed={onToggleThreadCollapsed}
              />
            </Fragment>
          );
        }}
      />
    </SortableContext>
  );

  if (sectionDnd) {
    const showEndPreview =
      sectionDnd.dragOverParentKey === PINNED_THREAD_PARENT_KEY &&
      sectionDnd.reorderTarget === null &&
      inlinePreviewBeforeKey === null;

    return (
      <div
        ref={setDropContainerRef}
        data-sidebar-sticky-section=""
        className="relative space-y-0.5"
        onClickCapture={sectionDnd.onClickCapture}
      >
        {renderWindowedSortableList(true)}
        <DropPreviewRow depth={0} visible={showEndPreview} />
      </div>
    );
  }

  return (
    <div
      data-sidebar-sticky-section=""
      className="relative space-y-0.5"
      onClickCapture={localDnd.onClickCapture}
    >
      {visibleNodes.length > 1 ? (
        <DndContext {...localDnd.dndContextProps}>
          {renderWindowedSortableList(false)}
        </DndContext>
      ) : (
        visibleNodes.map((node) => (
          <PlainPinnedRow
            key={getNodeId(node)}
            node={node}
            selectedThreadId={filterSelectedForSubtree(node, selectedThreadId)}
            collapsedThreadIds={collapsedThreadIds}
            onProjectSelect={onProjectSelect}
            onToggleThreadCollapsed={onToggleThreadCollapsed}
            consumeClickSuppression={localDnd.consumeClickSuppression}
          />
        ))
      )}
    </div>
  );
});
