export const haveSameOrder = (
  left: readonly string[],
  right: readonly string[],
): boolean =>
  left.length === right.length && left.every((id, i) => id === right[i]);

/**
 * Stored ids first, then items the user never sorted. The normalized order keeps ids without an item (a plugin that
 * is still loading), so they get their place back when they return.
 */
export function arrangeByStoredOrder<TItem>({
  items,
  getId,
  storedOrder,
}: {
  items: readonly TItem[];
  getId: (item: TItem) => string;
  storedOrder: readonly string[];
}): { normalizedOrder: string[]; ordered: TItem[] } {
  const byId = new Map(items.map((item) => [getId(item), item]));
  const order = new Set(storedOrder);
  const sorted = [...order].flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
  const unsorted = items.filter((item) => {
    const id = getId(item);
    return !order.has(id) && order.add(id);
  });
  return { normalizedOrder: [...order], ordered: [...sorted, ...unsorted] };
}

/** Moves one visible id onto another. Hidden ids keep their exact places. */
export function reorderStoredOrder({
  activeId,
  overId,
  order,
  visibleIds,
}: {
  activeId: string;
  overId: string;
  order: readonly string[];
  visibleIds: readonly string[];
}): string[] | null {
  const visible = new Set(visibleIds);
  const moved = [...visibleIds];
  const from = moved.indexOf(activeId);
  const to = moved.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  moved.splice(to, 0, ...moved.splice(from, 1));
  let next = 0;
  return order.map((id) => (visible.has(id) ? (moved[next++] ?? id) : id));
}
