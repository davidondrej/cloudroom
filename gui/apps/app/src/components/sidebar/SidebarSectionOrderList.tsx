import { DndContext } from "@dnd-kit/core";
import { useMemo, type ReactNode } from "react";
import type { ReorderDndContextProps } from "@/components/ui/useReorderDnd";
import { reuseSameItems, useStableValue } from "@/hooks/useStableValue";
import { SortableContext, verticalListSortingStrategy } from "@/lib/sortable";
import type { SidebarSectionId } from "./sidebarCollapsedAtoms";

interface SectionOrderListProps {
  children: (sectionId: SidebarSectionId) => ReactNode;
  dndContextProps?: ReorderDndContextProps;
  order: readonly SidebarSectionId[];
  trailing?: ReactNode;
}

export function SidebarSectionOrderList(props: SectionOrderListProps) {
  const { children, dndContextProps, order, trailing } = props;
  // `order` is rebuilt on every sidebar update; a new `items` array would
  // change dnd-kit's context and redraw every sortable section.
  const memoizedOrder = useStableValue(order, reuseSameItems);
  const sortableItems = useMemo(() => [...memoizedOrder], [memoizedOrder]);

  const listMarkup = (
    <SortableContext
      items={sortableItems}
      strategy={verticalListSortingStrategy}
    >
      <div
        data-sidebar-dnd-root={dndContextProps ? "" : undefined}
        className="space-y-4"
      >
        {order.map((id) => children(id))}
      </div>
    </SortableContext>
  );

  if (!dndContextProps) {
    return listMarkup;
  }

  return (
    <DndContext {...dndContextProps}>
      {listMarkup}
      {trailing}
    </DndContext>
  );
}
