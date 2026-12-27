import type { RefCallback } from "react";

export type SidebarNestTargetState = "valid" | "blocked" | "unchanged";
export type SidebarReorderPlacement = "before" | "after";

export interface ThreadRowNestDrop {
  setNodeRef: RefCallback<HTMLDivElement>;
  state: SidebarNestTargetState | null;
  reorderPlacement: SidebarReorderPlacement | null;
}

const ROW_DROPPABLE_NAMESPACE = "sidebar:thread-row:";

export function getSidebarThreadRowDroppableId(threadId: string): string {
  return ROW_DROPPABLE_NAMESPACE + threadId;
}

export function parseSidebarThreadRowDroppableId(
  droppableId: string,
): string | null {
  if (!droppableId.startsWith(ROW_DROPPABLE_NAMESPACE)) {
    return null;
  }
  return droppableId.substring(ROW_DROPPABLE_NAMESPACE.length);
}
