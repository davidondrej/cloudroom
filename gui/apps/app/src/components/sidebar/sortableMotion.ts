import type {
  DraggableAttributes,
  DraggableSyntheticListeners,
} from "@dnd-kit/core";
import { useMemo, type CSSProperties } from "react";
import { sortableTranslate, useSortable } from "@/lib/sortable";

export const SIDEBAR_DRAG_OVERLAY_DROP_ANIMATION = null;

export interface SidebarSortableDragBindings {
  attributes: DraggableAttributes;
  disabled: boolean;
  listeners: DraggableSyntheticListeners;
  setActivatorNodeRef: (element: HTMLElement | null) => void;
}

interface SidebarSortableOptions {
  id: string;
  disabled: boolean;
  displace?: boolean;
}

interface SidebarSortableBindingState {
  dragBindings: SidebarSortableDragBindings;
  isOver: boolean;
  setNodeRef: (element: HTMLElement | null) => void;
  style: CSSProperties;
}

const REORDER_EASING = {
  duration: 160,
  easing: "cubic-bezier(0.2, 0, 0, 1)",
} as const;

export function useSidebarSortable(
  options: SidebarSortableOptions,
): SidebarSortableBindingState {
  const { id, disabled, displace = true } = options;
  const sortable = useSortable({
    id,
    disabled,
    transition: REORDER_EASING,
  });

  const style = useMemo<CSSProperties>(() => {
    const computed: CSSProperties = {};
    if (displace) {
      computed.transform = sortableTranslate(sortable.transform);
      computed.transition = sortable.transition;
    }
    if (sortable.isDragging) {
      computed.position = "relative";
      computed.zIndex = 100;
      computed.opacity = 0.8;
    }
    return computed;
  }, [displace, sortable.isDragging, sortable.transform, sortable.transition]);

  const dragBindings = useMemo<SidebarSortableDragBindings>(
    () => ({
      attributes: sortable.attributes,
      disabled,
      listeners: sortable.listeners,
      setActivatorNodeRef: sortable.setActivatorNodeRef,
    }),
    [
      disabled,
      sortable.attributes,
      sortable.listeners,
      sortable.setActivatorNodeRef,
    ],
  );

  return {
    dragBindings,
    isOver: sortable.isOver,
    setNodeRef: sortable.setNodeRef,
    style,
  };
}
