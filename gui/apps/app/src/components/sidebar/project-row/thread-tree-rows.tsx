import {
  buildSidebarEntitySectionId,
  getProjectThreadItemDescendants,
  getSidebarDndItemId,
  projectThreadItemContainsThread,
  type ProjectThreadItem,
  type ProjectThreadNode,
  type SidebarSectionDefinition,
  type SidebarSectionGroup,
} from "@cloudroom/client-core";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useDroppable } from "@dnd-kit/core";
import { useAtom } from "jotai";
import {
  Fragment,
  memo,
  useCallback,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { SidebarStickyGroup } from "@/components/ui/sidebar.js";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import { usePromptDraftHasInput } from "@/hooks/usePromptDraftStorage";
import { sidebarCollapsedThreadSectionsAtom } from "../sidebarCollapsedAtoms";
import { getSidebarItemKey } from "../sidebarDropPreviewPlacement";
import {
  SidebarHeaderControls,
  SidebarSectionMenuItems,
} from "../SidebarHeaderControls";
import { getSidebarThreadGroupLineLeft } from "../sidebarRowClasses";
import {
  getSidebarThreadRowDroppableId,
  type ThreadRowNestDrop,
} from "../sidebarThreadRowDroppable";
import { SidebarWindowedItems } from "../SidebarWindowedItems";
import {
  useSidebarSortable,
  type SidebarSortableDragBindings,
} from "../sortableMotion";
import { ThreadRow, type ThreadRowOptions } from "../ThreadRow";
import { TopLevelSidebarSection } from "../TopLevelSidebarSection";
import type { SectionThreadDndState } from "../useSectionThreadDnd";
import {
  DropPreviewRow,
  getDragGhostStyle,
  SortableThreadListScope,
  useWindowedThreadItems,
} from "./drag-chrome";

const MAX_STICKY_PARENT_DEPTH = 4;

function inferProjectId(item: ProjectThreadItem): string {
  if (item.kind === "thread") return item.node.thread.projectId;
  const first = item.group.items[0];
  return first ? inferProjectId(first) : PERSONAL_PROJECT_ID;
}

function selectWithinItem(
  item: ProjectThreadItem,
  selectedId: string | undefined,
): string | undefined {
  return selectedId && projectThreadItemContainsThread(item, selectedId)
    ? selectedId
    : undefined;
}

export interface ThreadTreeNodeRowProps {
  projectId: string;
  node: ProjectThreadNode;
  selectedThreadId?: string;
  collapsedThreadIds: Set<string>;
  onProjectSelect?: () => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  dragBindings?: SidebarSortableDragBindings;
  sectionDnd?: SectionThreadDndState | null;
  sortableRef?: (element: HTMLDivElement | null) => void;
  sortableStyle?: CSSProperties;
}

interface TreeEntryProps {
  projectId: string;
  item: ProjectThreadItem;
  selectedThreadId?: string;
  collapsedThreadIds: Set<string>;
  onProjectSelect?: () => void;
  onCreateThreadInSection?: (sectionId: string) => void;
  onRenameSection?: (section: SidebarSectionDefinition) => void;
  onRemoveSection?: (section: SidebarSectionDefinition) => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  dragBindings?: SidebarSortableDragBindings;
  isDropTargetActive?: boolean;
  sectionDnd?: SectionThreadDndState;
  sortableRef?: (element: HTMLDivElement | null) => void;
  sortableStyle?: CSSProperties;
}

const SectionGroupRow = memo(function SectionGroupRow({
  section,
  selectedThreadId,
  collapsedThreadIds,
  onProjectSelect,
  onCreateThreadInSection,
  onRenameSection,
  onRemoveSection,
  onToggleThreadCollapsed,
  consumeClickSuppression,
  dragBindings,
  isDropTargetActive = false,
  sectionDnd,
  sortableRef,
  sortableStyle,
}: Omit<TreeEntryProps, "item" | "projectId"> & {
  section: SidebarSectionGroup;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsedKeys, setCollapsedKeys] = useAtom(
    sidebarCollapsedThreadSectionsAtom,
  );
  const { key: sectionKey } = section;
  const isCollapsed = collapsedKeys.includes(sectionKey);

  const toggleSection = useCallback(() => {
    setCollapsedKeys((prev) =>
      prev.includes(sectionKey)
        ? prev.filter((item) => item !== sectionKey)
        : [...prev, sectionKey],
    );
  }, [sectionKey, setCollapsedKeys]);

  const beforePreviewKey =
    sectionDnd?.dropPreview?.parentKey === sectionKey
      ? sectionDnd.dropPreview.beforeItemKey
      : null;
  const showTrailingPreview =
    sectionDnd?.dragOverParentKey === sectionKey &&
    (isCollapsed || beforePreviewKey === null);

  const sectionItems = sectionDnd?.itemIdsByParentKey.get(sectionKey);
  const emptyingByDrag =
    sectionDnd?.activeThread != null &&
    sectionDnd.dragOverParentKey !== null &&
    sectionDnd.dragOverParentKey !== sectionKey &&
    sectionItems?.length === 1 &&
    sectionItems[0] === sectionDnd.activeThread.id;

  const showItems = !isCollapsed && section.items.length > 0;
  // Allow collapsed drop previews to render when showChildrenWhenCollapsed is true.
  const showBody = showItems || showTrailingPreview;

  const descendants = useMemo(
    () => getProjectThreadItemDescendants(section.items),
    [section.items],
  );
  const windowState = useWindowedThreadItems({
    items: section.items,
    collapsedThreadIds,
    selectedThreadId,
  });

  const body = showBody ? (
    <div
      className={cn("relative", emptyingByDrag ? "space-y-0" : "space-y-px")}
    >
      {showItems ? (
        <SortableThreadListScope sectionDnd={sectionDnd} parentKey={sectionKey}>
          <SidebarWindowedItems
            itemKeys={windowState.itemKeys}
            estimateRows={windowState.estimateRows}
            getNavigationEntries={windowState.getNavigationEntries}
            alwaysMountedKeys={windowState.alwaysMountedKeys}
            renderItem={(index) => {
              const entry = section.items[index];
              if (!entry) return null;
              const entryKey = getSidebarItemKey(entry);
              return (
                <Fragment key={entryKey}>
                  {beforePreviewKey === entryKey ? (
                    <DropPreviewRow depth={0} />
                  ) : null}
                  <DndAwareTreeItemRow
                    projectId={inferProjectId(entry)}
                    item={entry}
                    selectedThreadId={selectWithinItem(entry, selectedThreadId)}
                    collapsedThreadIds={collapsedThreadIds}
                    onProjectSelect={onProjectSelect}
                    onCreateThreadInSection={onCreateThreadInSection}
                    onRenameSection={onRenameSection}
                    onRemoveSection={onRemoveSection}
                    onToggleThreadCollapsed={onToggleThreadCollapsed}
                    sectionDnd={sectionDnd}
                  />
                </Fragment>
              );
            }}
          />
        </SortableThreadListScope>
      ) : null}
      {sectionDnd ? (
        <DropPreviewRow visible={showTrailingPreview} depth={0} />
      ) : null}
    </div>
  ) : null;

  return (
    <TopLevelSidebarSection
      label={section.name}
      sectionId={section.id}
      actions={
        <SidebarHeaderControls
          label={`${section.name} section`}
          sectionId={buildSidebarEntitySectionId("section", section.id)}
          onNewThread={
            onCreateThreadInSection
              ? () => onCreateThreadInSection(section.id)
              : undefined
          }
          onOpenChange={setMenuOpen}
        >
          <SidebarSectionMenuItems
            onRename={
              onRenameSection ? () => onRenameSection(section) : undefined
            }
            onRemove={
              onRemoveSection ? () => onRemoveSection(section) : undefined
            }
          />
        </SidebarHeaderControls>
      }
      actionsOpen={menuOpen}
      actionsMobileAlways
      collapseControl={{ isCollapsed, onToggleCollapsed: toggleSection }}
      collapsedActivity={section.activity}
      collapsedThreads={descendants}
      consumeClickSuppression={consumeClickSuppression}
      dragBindings={dragBindings}
      isDropTargetActive={isDropTargetActive}
      sectionRef={sortableRef}
      sectionStyle={sortableStyle}
      childrenInset={!emptyingByDrag}
      showChildrenWhenCollapsed={showTrailingPreview}
    >
      {body}
    </TopLevelSidebarSection>
  );
});

const RenderedTreeEntry = memo(function RenderedTreeEntry(
  props: TreeEntryProps,
) {
  if (props.item.kind === "section") {
    const { item, projectId: _ignored, ...rest } = props;
    return <SectionGroupRow {...rest} section={item.group} />;
  }
  const { item, ...rest } = props;
  return <ThreadTreeNodeRow {...rest} node={item.node} />;
});

const SortableTreeEntry = memo(function SortableTreeEntry({
  sectionDnd,
  ...rest
}: TreeEntryProps & { sectionDnd: SectionThreadDndState }) {
  const isSection = rest.item.kind === "section";
  const sortableId =
    rest.item.kind === "section"
      ? buildSidebarEntitySectionId("section", rest.item.group.id)
      : getSidebarDndItemId(rest.item);

  const sortable = useSidebarSortable({
    id: sortableId,
    disabled: false,
    displace: isSection,
  });

  const ghosted = !isSection && sectionDnd.activeThread?.id === sortableId;
  const resolvedStyle = ghosted
    ? getDragGhostStyle(sortable.style)
    : sortable.style;

  return (
    <RenderedTreeEntry
      {...rest}
      consumeClickSuppression={sectionDnd.consumeClickSuppression}
      dragBindings={sortable.dragBindings}
      isDropTargetActive={isSection ? sortable.isOver : undefined}
      sectionDnd={sectionDnd}
      sortableRef={sortable.setNodeRef}
      sortableStyle={resolvedStyle}
    />
  );
});

export const DndAwareTreeItemRow = memo(function DndAwareTreeItemRow(
  props: TreeEntryProps,
) {
  if (!props.sectionDnd) {
    return <RenderedTreeEntry {...props} />;
  }
  return <SortableTreeEntry {...props} sectionDnd={props.sectionDnd} />;
});

export const ThreadTreeNodeRow = memo(function ThreadTreeNodeRow({
  projectId,
  node,
  selectedThreadId,
  collapsedThreadIds,
  onProjectSelect,
  onToggleThreadCollapsed,
  consumeClickSuppression,
  dragBindings,
  sectionDnd,
  sortableRef,
  sortableStyle,
}: ThreadTreeNodeRowProps) {
  const threadId = node.thread.id;
  const isCollapsed = collapsedThreadIds.has(threadId);
  const hasChildren = node.children.length > 0;
  const dndEnabled = sectionDnd != null;

  const { setNodeRef: setDropRef } = useDroppable({
    id: getSidebarThreadRowDroppableId(threadId),
    disabled: !dndEnabled,
    resizeObserverConfig: { disabled: !dndEnabled },
  });
  const combinedRef = useComposedRefs<HTMLDivElement>(setDropRef, sortableRef);

  const nestState =
    sectionDnd?.nestTarget?.threadId === threadId
      ? sectionDnd.nestTarget.state
      : null;
  const reorderPlacement =
    sectionDnd?.reorderTarget?.threadId === threadId
      ? sectionDnd.reorderTarget.placement
      : null;

  const nestDrop = useMemo<ThreadRowNestDrop | undefined>(
    () =>
      dndEnabled
        ? { setNodeRef: combinedRef, state: nestState, reorderPlacement }
        : undefined,
    [combinedRef, dndEnabled, nestState, reorderPlacement],
  );

  const options = useMemo<ThreadRowOptions>(() => {
    const base = {
      depth: node.depth,
      isCompact: node.depth > 0,
      ...(consumeClickSuppression ? { consumeClickSuppression } : {}),
      ...(dragBindings ? { dragBindings } : {}),
      ...(nestDrop ? { nestDrop } : {}),
    };
    if (!hasChildren) {
      return { ...base, kind: "default" };
    }
    const stickyLevel =
      node.depth < MAX_STICKY_PARENT_DEPTH ? node.depth : undefined;
    return {
      ...base,
      kind: "parent",
      isCollapsed,
      childCount: node.stats.childCount,
      childActivity: node.stats.childActivity,
      ...(stickyLevel !== undefined ? { stickyLevel } : {}),
      onToggleCollapsed: onToggleThreadCollapsed,
    };
  }, [
    consumeClickSuppression,
    dragBindings,
    hasChildren,
    isCollapsed,
    nestDrop,
    node,
    onToggleThreadCollapsed,
  ]);

  const ownProjectId = node.thread.projectId;
  const hasDraft = usePromptDraftHasInput({
    kind: "thread",
    projectId: ownProjectId,
    threadId,
  });

  const childWindow = useWindowedThreadItems({
    items: node.children,
    collapsedThreadIds,
    selectedThreadId,
  });

  const renderedRow = (
    <ThreadRow
      projectId={ownProjectId}
      thread={node.thread}
      crossProjectId={ownProjectId !== projectId ? ownProjectId : null}
      isActive={selectedThreadId === threadId}
      hasComposerDraft={hasDraft}
      onProjectSelect={onProjectSelect}
      options={options}
    />
  );

  if (!hasChildren && !sortableRef) {
    return renderedRow;
  }

  return (
    <SidebarStickyGroup style={sortableStyle} className="space-y-0.5">
      {renderedRow}
      {!isCollapsed && hasChildren ? (
        <div
          className="room-sidebar-children space-y-px"
          style={
            {
              "--branch-x": `${getSidebarThreadGroupLineLeft(node.depth)}px`,
              "--branch-depth": node.depth + 1,
            } as CSSProperties
          }
        >
          <SidebarWindowedItems
            itemKeys={childWindow.itemKeys}
            estimateRows={childWindow.estimateRows}
            getNavigationEntries={childWindow.getNavigationEntries}
            alwaysMountedKeys={childWindow.alwaysMountedKeys}
            renderItem={(index) => {
              const child = node.children[index];
              if (!child) return null;
              return (
                <DndAwareTreeItemRow
                  key={getSidebarItemKey(child)}
                  projectId={ownProjectId}
                  item={child}
                  selectedThreadId={selectWithinItem(child, selectedThreadId)}
                  collapsedThreadIds={collapsedThreadIds}
                  onProjectSelect={onProjectSelect}
                  onToggleThreadCollapsed={onToggleThreadCollapsed}
                  sectionDnd={sectionDnd ?? undefined}
                />
              );
            }}
          />
        </div>
      ) : null}
    </SidebarStickyGroup>
  );
});

export interface ThreadTreeItemListProps {
  items: readonly ProjectThreadItem[];
  sectionDnd: SectionThreadDndState | null;
  previewBeforeKey?: string | null;
  focusItemKey?: string;
  projectId?: string;
  sortableParentKey?: string;
  selectedThreadId?: string;
  collapsedThreadIds: Set<string>;
  onProjectSelect?: () => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  onCreateThreadInSection?: (sectionId: string) => void;
  onRenameSection?: (section: SidebarSectionDefinition) => void;
  onRemoveSection?: (section: SidebarSectionDefinition) => void;
}

export function ThreadTreeItemList({
  items,
  focusItemKey,
  sectionDnd,
  previewBeforeKey = null,
  projectId,
  sortableParentKey,
  selectedThreadId,
  collapsedThreadIds,
  onProjectSelect,
  onToggleThreadCollapsed,
  onCreateThreadInSection,
  onRenameSection,
  onRemoveSection,
}: ThreadTreeItemListProps) {
  const windowState = useWindowedThreadItems({
    items,
    collapsedThreadIds,
    selectedThreadId,
  });

  const windowedList = (
    <SidebarWindowedItems
      itemKeys={windowState.itemKeys}
      focusItemKey={focusItemKey}
      estimateRows={windowState.estimateRows}
      getNavigationEntries={windowState.getNavigationEntries}
      alwaysMountedKeys={windowState.alwaysMountedKeys}
      renderItem={(index) => {
        const entry = items[index];
        if (!entry) return null;
        const key = getSidebarItemKey(entry);
        return (
          <Fragment key={key}>
            {previewBeforeKey === key ? <DropPreviewRow depth={0} /> : null}
            <DndAwareTreeItemRow
              projectId={projectId ?? inferProjectId(entry)}
              item={entry}
              selectedThreadId={selectWithinItem(entry, selectedThreadId)}
              collapsedThreadIds={collapsedThreadIds}
              onProjectSelect={onProjectSelect}
              onToggleThreadCollapsed={onToggleThreadCollapsed}
              onCreateThreadInSection={onCreateThreadInSection}
              onRenameSection={onRenameSection}
              onRemoveSection={onRemoveSection}
              sectionDnd={sectionDnd ?? undefined}
            />
          </Fragment>
        );
      }}
    />
  );

  return (
    <div
      data-sidebar-sticky-section=""
      className="relative space-y-0.5"
      onClickCapture={sectionDnd?.onClickCapture}
    >
      {sortableParentKey !== undefined ? (
        <SortableThreadListScope
          sectionDnd={sectionDnd}
          parentKey={sortableParentKey}
        >
          {windowedList}
        </SortableThreadListScope>
      ) : (
        windowedList
      )}
    </div>
  );
}
