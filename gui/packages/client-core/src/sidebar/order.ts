import { arrayMove } from "../array-move.js";

const ENTITY_KINDS = ["project", "section", "machine", "harness"] as const;
type SidebarEntitySectionKind = (typeof ENTITY_KINDS)[number];

export type CollapsibleSidebarSectionId = "pinned" | "threads";
export type SidebarSectionId =
  | CollapsibleSidebarSectionId
  | `${SidebarEntitySectionKind}:${string}`;

/** One stored slot that older versions used for all entities of a kind. */
export type LegacySidebarEntityAnchor =
  | "projects"
  | "sections"
  | "machines"
  | "harnesses";

export function buildSidebarEntitySectionId(
  kind: SidebarEntitySectionKind,
  id: string,
): SidebarSectionId {
  return `${kind}:${id}`;
}

function isSidebarSectionId(id: string): id is SidebarSectionId {
  return (
    id === "pinned" ||
    id === "threads" ||
    ENTITY_KINDS.some(
      (kind) => id.startsWith(`${kind}:`) && id.length > kind.length + 1,
    )
  );
}

export function reorderSidebarSectionOrder({
  activeId,
  overId,
  order,
}: {
  activeId: string;
  order: readonly SidebarSectionId[];
  overId: string;
}): SidebarSectionId[] | null {
  if (activeId === overId) return null;
  if (!isSidebarSectionId(activeId) || !isSidebarSectionId(overId)) return null;
  const from = order.indexOf(activeId);
  const to = order.indexOf(overId);
  return from < 0 || to < 0 ? null : arrayMove(order, from, to);
}

export function normalizeSidebarSectionOrder({
  storedOrder,
  entitySectionIds,
  legacyEntityAnchor,
  hasPinnedSection,
  hasThreadsSection = true,
}: {
  entitySectionIds: readonly SidebarSectionId[];
  hasPinnedSection: boolean;
  hasThreadsSection?: boolean;
  legacyEntityAnchor: LegacySidebarEntityAnchor;
  storedOrder: readonly string[];
}): SidebarSectionId[] {
  const entities = new Set(entitySectionIds);
  const wanted = new Set<string>(entitySectionIds);
  if (hasPinnedSection) wanted.add("pinned");
  if (hasThreadsSection) wanted.add("threads");
  // A Set keeps each id once, at its first place.
  const placed = new Set<SidebarSectionId>();
  for (const id of storedOrder) {
    if (id === legacyEntityAnchor) {
      for (const entity of entities) placed.add(entity);
    } else if (isSidebarSectionId(id) && wanted.has(id)) {
      placed.add(id);
    }
  }

  const order = [...placed];
  if (hasPinnedSection && !placed.has("pinned")) order.unshift("pinned");
  // Look ids up in Sets only: people have thousands of projects.
  const present = new Set(order);
  const missing = entitySectionIds.filter((id) => !present.has(id));
  const lastEntity = order.reduce(
    (last, id, index) => (entities.has(id) ? index : last),
    -1,
  );
  const threads = present.has("threads")
    ? order.indexOf("threads")
    : order.length;
  const at = lastEntity < 0 ? threads : lastEntity + 1;
  const complete = [...order.slice(0, at), ...missing, ...order.slice(at)];
  if (hasThreadsSection && !complete.includes("threads")) {
    complete.push("threads");
  }
  return complete;
}

/** Returns the same array when nothing moves, so callers can skip the write. */
export function moveProjectToTopOfSectionOrder(
  storedOrder: string[],
  projectId: string,
): string[] {
  const sectionId = buildSidebarEntitySectionId("project", projectId);
  const isProjectSlot = (id: string) =>
    id === "projects" || id.startsWith("project:");
  if (storedOrder.find(isProjectSlot) === sectionId) return storedOrder;
  const order = storedOrder.filter((id) => id !== sectionId);
  const firstProject = order.findIndex(isProjectSlot);
  order.splice(
    firstProject < 0 ? order.indexOf("pinned") + 1 : firstProject,
    0,
    sectionId,
  );
  return order;
}

interface NeighborReorderItem {
  id: string;
}

export interface NeighborReorderRequest {
  itemId: string;
  nextItemId: string | null;
  previousItemId: string | null;
}

export function buildNeighborReorderRequest<Item extends NeighborReorderItem>({
  activeId,
  items,
  overId,
}: {
  activeId: string;
  items: readonly Item[];
  overId: string;
}): NeighborReorderRequest | null {
  const from = items.findIndex((item) => item.id === activeId);
  const to = items.findIndex((item) => item.id === overId);
  if (from < 0 || to < 0 || from === to) return null;
  const ids = arrayMove(items, from, to).map((item) => item.id);
  const at = ids.indexOf(activeId);
  const [previousItemId = null, nextItemId = null] = [ids[at - 1], ids[at + 1]];
  return { itemId: activeId, previousItemId, nextItemId };
}

export function applyNeighborReorder<Item extends NeighborReorderItem>({
  items,
  request: { itemId, previousItemId, nextItemId },
}: {
  items: readonly Item[];
  request: NeighborReorderRequest;
}): Item[] {
  const item = items.find(({ id }) => id === itemId);
  const rest = items.filter(({ id }) => id !== itemId);
  const neighborId = previousItemId ?? nextItemId;
  const neighbor = rest.findIndex(({ id }) => id === neighborId);
  if (!item || (neighborId !== null && neighbor < 0)) return [...items];
  // Without a neighbour the index is -1: the item goes first.
  const index = previousItemId === null ? Math.max(neighbor, 0) : neighbor + 1;
  return [...rest.slice(0, index), item, ...rest.slice(index)];
}
