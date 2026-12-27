import { createOrderKeyBetween } from "./order-keys.js";

export type NeighborReorderOutcome<TItem> =
  | { kind: "reordered"; items: TItem[] }
  | { kind: "unchanged"; items: TItem[] }
  | { kind: "stale_neighbor" }
  | { kind: "invalid_neighbor_order" };

export interface ExecuteNeighborReorderArgs<TItem extends { id: string }> {
  allowUnlistedSubject?: boolean;
  applySortKey: (sortKey: string) => boolean;
  getSortKey: (item: TItem) => string | null;
  listItems: () => TItem[];
  movedId: string;
  nextId: string | null;
  previousId: string | null;
  resolveNeighbor: (neighborId: string) => TItem | null;
}

export function executeNeighborReorder<TItem extends { id: string }>(
  args: ExecuteNeighborReorderArgs<TItem>,
): NeighborReorderOutcome<TItem> {
  let previousItem: TItem | null = null;
  if (args.previousId !== null) {
    if (args.previousId === args.movedId) {
      return { kind: "stale_neighbor" };
    }
    previousItem = args.resolveNeighbor(args.previousId);
    if (previousItem === null) {
      return { kind: "stale_neighbor" };
    }
  }

  let nextItem: TItem | null = null;
  if (args.nextId !== null) {
    if (args.nextId === args.movedId) {
      return { kind: "stale_neighbor" };
    }
    nextItem = args.resolveNeighbor(args.nextId);
    if (nextItem === null) {
      return { kind: "stale_neighbor" };
    }
  }

  const previousKey = previousItem ? args.getSortKey(previousItem) : null;
  const nextKey = nextItem ? args.getSortKey(nextItem) : null;
  if (
    (previousItem !== null && previousKey === null) ||
    (nextItem !== null && nextKey === null)
  ) {
    return { kind: "stale_neighbor" };
  }
  if (previousKey !== null && nextKey !== null && previousKey >= nextKey) {
    return { kind: "invalid_neighbor_order" };
  }

  const currentItems = args.listItems();
  const currentIndex = currentItems.findIndex((item) => item.id === args.movedId);
  if (currentIndex === -1 && !args.allowUnlistedSubject) {
    return { kind: "stale_neighbor" };
  }

  const currentPrevId = currentItems[currentIndex - 1]?.id ?? null;
  const currentNextId = currentItems[currentIndex + 1]?.id ?? null;
  if (currentPrevId === args.previousId && currentNextId === args.nextId) {
    return { kind: "unchanged", items: currentItems };
  }

  const sortKey = createOrderKeyBetween({ previousKey, nextKey });
  if (!args.applySortKey(sortKey)) {
    return { kind: "stale_neighbor" };
  }

  return {
    kind: "reordered",
    items: args.listItems(),
  };
}
