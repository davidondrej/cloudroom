import {
  buildSidebarEntitySectionId,
  getSidebarDndItemId,
  type ProjectThreadItem,
  type ProjectThreadNode,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import type { SidebarSectionId } from "../sidebarCollapsedAtoms";
import {
  PINNED_THREAD_PARENT_KEY,
  type CollectSectionThreadDndLookupOptions,
  type SectionThreadDndLookup,
  type SectionThreadDropDecision,
} from "./types";

const RECOGNIZED_GROUP_PREFIX = /^(?:project|section|machine):/;

function mapGroupKeyToSectionId(groupKey: string): SidebarSectionId {
  if (
    groupKey === "pinned" ||
    groupKey === "threads" ||
    RECOGNIZED_GROUP_PREFIX.test(groupKey)
  ) {
    return groupKey as SidebarSectionId;
  }
  return buildSidebarEntitySectionId("section", groupKey);
}

class SectionTreeIndexBuilder {
  readonly index: SectionThreadDndLookup;
  private readonly groupedMode: boolean;

  constructor(containerId: string, groupedMode: boolean) {
    this.groupedMode = groupedMode;
    this.index = {
      sectionParentKeyBySectionId: new Map<string, string>([
        ["threads", containerId],
        ["pinned", PINNED_THREAD_PARENT_KEY],
      ]),
      sectionSectionIdByParentKey: new Map<string, SidebarSectionId>([
        [containerId, "threads"],
        [PINNED_THREAD_PARENT_KEY, "pinned"],
      ]),
      sectionIdByParentKey: new Map<string, string | null>([
        [containerId, null],
      ]),
      sectionNameByParentKey: new Map(),
      itemIdsByParentKey: new Map(),
      itemKindById: new Map(),
      parentKeyByItemId: new Map(),
      threadByItemId: new Map(),
      nodeByItemId: new Map(),
      nestParentIdByItemId: new Map(),
    };
  }

  addPinned(
    pinnedThreads: readonly ThreadListEntry[],
    pinnedNodes: readonly ProjectThreadNode[],
  ): void {
    const pinnedIds: string[] = [];
    for (const thread of pinnedThreads) {
      pinnedIds.push(thread.id);
      this.registerThreadMetadata(thread.id, thread, PINNED_THREAD_PARENT_KEY);
    }
    this.index.itemIdsByParentKey.set(PINNED_THREAD_PARENT_KEY, pinnedIds);

    for (const root of pinnedNodes) {
      this.index.nodeByItemId.set(root.thread.id, root);
      this.walkChildren(
        root.thread.id,
        root.children,
        PINNED_THREAD_PARENT_KEY,
      );
    }
  }

  addContainerItems(
    parentKey: string,
    items: readonly ProjectThreadItem[],
  ): void {
    const childIds: string[] = [];
    for (const item of items) {
      const id = getSidebarDndItemId(item);
      childIds.push(id);
      this.index.itemKindById.set(id, item.kind);
      this.index.parentKeyByItemId.set(id, parentKey);

      if (item.kind === "thread") {
        this.index.threadByItemId.set(id, item.node.thread);
        this.index.nodeByItemId.set(id, item.node);
        this.walkChildren(id, item.node.children, parentKey);
      } else {
        const sectionId = this.groupedMode
          ? mapGroupKeyToSectionId(item.group.key)
          : buildSidebarEntitySectionId("section", item.group.id);
        this.index.sectionParentKeyBySectionId.set(sectionId, item.group.key);
        this.index.sectionSectionIdByParentKey.set(item.group.key, sectionId);
        this.index.sectionIdByParentKey.set(item.group.key, item.group.id);
        this.index.sectionNameByParentKey.set(item.group.key, item.group.name);
        this.addContainerItems(item.group.key, item.group.items);
      }
    }
    this.index.itemIdsByParentKey.set(parentKey, childIds);
  }

  private registerThreadMetadata(
    threadId: string,
    thread: ThreadListEntry,
    parentKey: string,
  ): void {
    this.index.itemKindById.set(threadId, "thread");
    this.index.parentKeyByItemId.set(threadId, parentKey);
    this.index.threadByItemId.set(threadId, thread);
  }

  private walkChildren(
    parentThreadId: string,
    children: readonly ProjectThreadItem[],
    containerKey: string,
  ): void {
    for (const entry of children) {
      if (entry.kind !== "thread") continue;
      const { node } = entry;
      const id = node.thread.id;
      this.registerThreadMetadata(id, node.thread, containerKey);
      this.index.nodeByItemId.set(id, node);
      this.index.nestParentIdByItemId.set(id, parentThreadId);
      if (node.children.length > 0) {
        this.walkChildren(id, node.children, containerKey);
      }
    }
  }
}

export function collectSectionThreadDndLookup(
  items: readonly ProjectThreadItem[],
  containerId: string,
  pinnedThreads: readonly ThreadListEntry[] = [],
  pinnedRootNodes: readonly ProjectThreadNode[] = [],
  options: CollectSectionThreadDndLookupOptions = {},
): SectionThreadDndLookup {
  const builder = new SectionTreeIndexBuilder(
    containerId,
    options.groups === true,
  );
  builder.addPinned(pinnedThreads, pinnedRootNodes);
  builder.addContainerItems(containerId, items);
  return builder.index;
}

export function isThreadWithinSubtree(
  lookup: SectionThreadDndLookup,
  rootThreadId: string,
  candidateThreadId: string,
): boolean {
  let cursor: string | undefined = candidateThreadId;
  const visited = new Set<string>();
  while (cursor !== undefined) {
    if (cursor === rootThreadId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    cursor = lookup.nestParentIdByItemId.get(cursor);
  }
  return false;
}

export function getRootProjectId(
  lookup: SectionThreadDndLookup,
  threadId: string,
): string | undefined {
  let ancestor = threadId;
  let parent = lookup.nestParentIdByItemId.get(ancestor);
  while (parent !== undefined) {
    ancestor = parent;
    parent = lookup.nestParentIdByItemId.get(ancestor);
  }
  return lookup.threadByItemId.get(ancestor)?.projectId;
}

export function resolveSectionThreadSectionOverId(
  lookup: SectionThreadDndLookup,
  overId: string,
): string {
  const byParentKey = lookup.sectionSectionIdByParentKey.get(overId);
  if (byParentKey) return byParentKey;

  const containerKey = lookup.parentKeyByItemId.get(overId);
  return (
    (containerKey && lookup.sectionSectionIdByParentKey.get(containerKey)) ||
    overId
  );
}

const LANDED_PREDICATES: {
  [K in SectionThreadDropDecision["kind"]]: (
    lookup: SectionThreadDndLookup,
    decision: Extract<SectionThreadDropDecision, { kind: K }>,
  ) => boolean;
} = {
  move: (lookup, d) =>
    lookup.parentKeyByItemId.get(d.activeId) === d.toParentKey,
  unpin: (lookup, d) =>
    lookup.parentKeyByItemId.get(d.activeId) === d.toParentKey,
  "move-project": (lookup, d) =>
    lookup.parentKeyByItemId.get(d.activeId) === d.toParentKey,
  detach: (lookup, d) =>
    lookup.parentKeyByItemId.get(d.activeId) === d.toParentKey &&
    !lookup.nestParentIdByItemId.has(d.activeId),
  nest: (lookup, d) =>
    lookup.nestParentIdByItemId.get(d.activeId) === d.parentThreadId,
  pin: (lookup, d) =>
    lookup.parentKeyByItemId.get(d.activeId) === PINNED_THREAD_PARENT_KEY,
  "reorder-pinned": () => true,
  rejected: () => true,
};

export function hasDropDecisionLanded(
  lookup: SectionThreadDndLookup,
  decision: SectionThreadDropDecision,
): boolean {
  const predicate = LANDED_PREDICATES[decision.kind] as (
    lookup: SectionThreadDndLookup,
    decision: SectionThreadDropDecision,
  ) => boolean;
  return predicate(lookup, decision);
}
