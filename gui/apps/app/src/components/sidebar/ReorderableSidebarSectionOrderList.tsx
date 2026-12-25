import type { ReactNode } from "react";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import { SectionThreadDragOverlayPortal } from "./ProjectRow";
import { SectionThreadDndProvider } from "./SectionThreadDndContext";
import { SidebarSectionOrderList } from "./SidebarSectionOrderList";
import type { SidebarSectionId } from "./sidebarCollapsedAtoms";
import type { SectionThreadDndState } from "./useSectionThreadDnd";

const NEVER_SUPPRESS_CLICK: ConsumeDragClickSuppression = () => false;

interface ReorderableSectionOrderListProps {
  children: (
    sectionId: SidebarSectionId,
    consumeClickSuppression: ConsumeDragClickSuppression,
  ) => ReactNode;
  order: readonly SidebarSectionId[];
  threadDnd: SectionThreadDndState | null;
}

export function ReorderableSidebarSectionOrderList({
  children,
  order,
  threadDnd,
}: ReorderableSectionOrderListProps) {
  const clickGuard = threadDnd?.consumeClickSuppression ?? NEVER_SUPPRESS_CLICK;
  const list = (
    <SidebarSectionOrderList
      order={order}
      dndContextProps={threadDnd?.dndContextProps}
      trailing={
        threadDnd ? (
          <SectionThreadDragOverlayPortal
            activeThread={threadDnd.activeThread}
          />
        ) : undefined
      }
    >
      {(sectionId) => children(sectionId, clickGuard)}
    </SidebarSectionOrderList>
  );

  return threadDnd ? (
    <SectionThreadDndProvider value={threadDnd}>
      {list}
    </SectionThreadDndProvider>
  ) : (
    list
  );
}
