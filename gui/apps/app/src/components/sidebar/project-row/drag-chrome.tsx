import {
  collectProjectThreadItemNavigationEntries,
  countProjectThreadItemRows,
  projectThreadItemContainsThread,
  type ProjectThreadItem,
  type ProjectThreadItemRowCountContext,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import { DragOverlay, useDroppable } from "@dnd-kit/core";
import { useAtomValue } from "jotai";
import {
  useCallback,
  useMemo,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { SidebarMenuSkeleton } from "@/components/ui/sidebar.js";
import { SortableContext, verticalListSortingStrategy } from "@/lib/sortable";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { sidebarCollapsedThreadSectionsAtom } from "../sidebarCollapsedAtoms";
import { getSidebarItemKey } from "../sidebarDropPreviewPlacement";
import { getSidebarThreadRowPaddingLeft } from "../sidebarRowClasses";
import {
  SIDEBAR_THREAD_DRAG_CHIP_CLASS,
  SIDEBAR_THREAD_DRAG_CHIP_STYLE,
  useSidebarThreadDragOverlayModifiers,
} from "../sidebarThreadDragChip";
import {
  addItemKeyRange,
  SELECTED_NEIGHBORHOOD_RADIUS,
} from "../SidebarWindowedItems";
import { SIDEBAR_DRAG_OVERLAY_DROP_ANIMATION } from "../sortableMotion";
import type { SectionThreadDndState } from "../useSectionThreadDnd";

export const EMPTY_STATE_TEXT_CLASS =
  "text-xs leading-4 text-subtle-foreground/60";

export function getDragGhostStyle(baseStyle: CSSProperties): CSSProperties {
  return {
    ...baseStyle,
    opacity: 0.35,
    pointerEvents: "none",
    outline: "1px dashed var(--sidebar-foreground)",
    outlineOffset: -1,
    borderRadius: "var(--radius-md)",
  };
}

export function DropPreviewRow(props: { depth: number; visible?: boolean }) {
  const { depth, visible = true } = props;
  return (
    <div
      aria-hidden="true"
      data-sidebar-section-drop-preview="true"
      data-visible={visible ? "true" : "false"}
      className="pointer-events-none relative my-0 h-0"
    >
      {visible && (
        <div
          className="absolute right-1 -top-px h-0.5 rounded-full bg-sidebar-ring"
          style={{ left: getSidebarThreadRowPaddingLeft(depth) }}
        />
      )}
    </div>
  );
}

export function SectionThreadDragOverlay(props: { thread: ThreadListEntry }) {
  return (
    <div
      aria-hidden="true"
      data-sidebar-section-drag-overlay="true"
      style={SIDEBAR_THREAD_DRAG_CHIP_STYLE}
      className={SIDEBAR_THREAD_DRAG_CHIP_CLASS}
    >
      <span className="min-w-0 flex-1 truncate">
        {getThreadDisplayTitle(props.thread)}
      </span>
    </div>
  );
}

export function SectionThreadDragOverlayPortal(props: {
  activeThread: ThreadListEntry | null;
}) {
  const modifiers = useSidebarThreadDragOverlayModifiers();
  return createPortal(
    <DragOverlay
      className="cursor-grabbing"
      dropAnimation={
        props.activeThread ? SIDEBAR_DRAG_OVERLAY_DROP_ANIMATION : null
      }
      modifiers={modifiers}
    >
      {props.activeThread ? (
        <SectionThreadDragOverlay thread={props.activeThread} />
      ) : null}
    </DragOverlay>,
    document.body,
  );
}

export function ThreadTreeLoadingSkeleton() {
  return (
    <div>
      <SidebarMenuSkeleton />
    </div>
  );
}

export function SortableThreadListScope(props: {
  children: ReactNode;
  sectionDnd?: SectionThreadDndState | null;
  parentKey: string;
}) {
  const { children, sectionDnd, parentKey } = props;
  const rawIds = sectionDnd?.itemIdsByParentKey.get(parentKey);
  const sortableIds = useMemo(() => [...(rawIds ?? [])], [rawIds]);

  if (!sectionDnd) {
    return <>{children}</>;
  }
  return (
    <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
      {children}
    </SortableContext>
  );
}

export function DroppableThreadContainer(props: {
  children: ReactNode;
  sectionDnd?: SectionThreadDndState | null;
  parentKey: string;
}) {
  const { setNodeRef } = useDroppable({
    id: props.parentKey,
    disabled: !props.sectionDnd,
  });
  return <div ref={setNodeRef}>{props.children}</div>;
}

export function useWindowedThreadItems(args: {
  items: readonly ProjectThreadItem[];
  collapsedThreadIds: Set<string>;
  selectedThreadId?: string;
}) {
  const { items, collapsedThreadIds, selectedThreadId } = args;
  const collapsedSections = useAtomValue(sidebarCollapsedThreadSectionsAtom);

  const itemKeys = useMemo(() => items.map(getSidebarItemKey), [items]);
  const rowCountContext = useMemo<ProjectThreadItemRowCountContext>(
    () => ({
      collapsedThreadIds,
      collapsedSectionKeys: new Set(collapsedSections),
    }),
    [collapsedSections, collapsedThreadIds],
  );

  const estimateRows = useCallback(
    (index: number) => {
      const entry = items[index];
      return entry ? countProjectThreadItemRows(entry, rowCountContext) : 1;
    },
    [items, rowCountContext],
  );

  const getNavigationEntries = useCallback(
    (index: number) => {
      const entry = items[index];
      return entry
        ? collectProjectThreadItemNavigationEntries(entry, rowCountContext)
        : [];
    },
    [items, rowCountContext],
  );

  const alwaysMountedKeys = useMemo(() => {
    if (!selectedThreadId) return undefined;
    const matchIndex = items.findIndex((entry) =>
      projectThreadItemContainsThread(entry, selectedThreadId),
    );
    if (matchIndex === -1) return undefined;

    const kept = new Set<string>();
    addItemKeyRange(
      kept,
      itemKeys,
      matchIndex - SELECTED_NEIGHBORHOOD_RADIUS,
      matchIndex + SELECTED_NEIGHBORHOOD_RADIUS + 1,
    );
    return kept;
  }, [itemKeys, items, selectedThreadId]);

  return { itemKeys, estimateRows, getNavigationEntries, alwaysMountedKeys };
}
