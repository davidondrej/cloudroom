import {
  applyNeighborReorder,
  buildNeighborReorderRequest,
  type NeighborReorderRequest,
} from "@cloudroom/client-core";
import type { DragEndEvent } from "@dnd-kit/core";
import { useCallback, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

export interface UseNeighborReorderSortableArgs<Item> {
  disabled: boolean;
  getId: (item: Item) => string;
  items: readonly Item[];
  onReorder: (
    request: NeighborReorderRequest,
    callbacks: { onSettled: () => void },
  ) => void;
}

interface NeighborReorderState<Item> {
  handleDragEnd: (event: DragEndEvent) => void;
  itemIds: string[];
  renderedItems: readonly Item[];
}

function projectOptimisticOrder<Item>(
  source: readonly Item[],
  optimisticOrder: readonly string[] | null,
  getId: (item: Item) => string,
): readonly Item[] {
  if (optimisticOrder === null) {
    return source;
  }

  const byId = new Map<string, Item>();
  for (const item of source) {
    byId.set(getId(item), item);
  }

  const ordered: Item[] = [];
  const emitted = new Set<string>();
  for (const id of optimisticOrder) {
    const match = byId.get(id);
    if (match === undefined) {
      return source;
    }
    ordered.push(match);
    emitted.add(id);
  }

  // Keep newly arrived items visible instead of hiding them during a pending reorder.
  for (const item of source) {
    const id = getId(item);
    if (!emitted.has(id)) {
      ordered.push(item);
    }
  }
  return ordered;
}

export function useNeighborReorderSortable<Item>({
  disabled,
  getId,
  items,
  onReorder,
}: UseNeighborReorderSortableArgs<Item>): NeighborReorderState<Item> {
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const activeTokenRef = useRef(0);

  const renderedItems = useMemo(
    () => projectOptimisticOrder(items, pendingOrder, getId),
    [getId, items, pendingOrder],
  );

  const itemIds = useMemo(
    () => renderedItems.map(getId),
    [getId, renderedItems],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (disabled) return;
      if (
        typeof event.active.id !== "string" ||
        typeof event.over?.id !== "string"
      ) {
        return;
      }

      const currentDescriptors = itemIds.map((id) => ({ id }));
      const moveRequest = buildNeighborReorderRequest({
        activeId: event.active.id,
        overId: event.over.id,
        items: currentDescriptors,
      });
      if (!moveRequest) return;

      const nextIds = applyNeighborReorder({
        items: currentDescriptors,
        request: moveRequest,
      }).map((entry) => entry.id);

      const token = ++activeTokenRef.current;
      flushSync(() => setPendingOrder(nextIds));

      onReorder(moveRequest, {
        onSettled: () => {
          if (activeTokenRef.current === token) {
            setPendingOrder(null);
          }
        },
      });
    },
    [disabled, itemIds, onReorder],
  );

  return { handleDragEnd, itemIds, renderedItems };
}
