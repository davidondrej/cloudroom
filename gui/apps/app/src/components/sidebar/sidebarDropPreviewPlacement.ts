import {
  buildPinnedSidebarState,
  buildProjectThreadGroups,
  buildSectionThreadList,
  CHRONOLOGICAL_CONTAINER_ID,
  getProjectThreadItemDescendants,
  type ProjectThreadItem,
  type ProjectThreadNode,
  type SidebarSectionDefinition,
  type ThreadComparator,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";

export type SidebarDropPreviewTarget =
  | { kind: "container"; parentKey: string; sectionId: string | null }
  | { kind: "group"; parentKey: string; items: readonly ProjectThreadItem[] }
  | { kind: "nest"; parentThreadId: string }
  | { kind: "pinned"; parentKey: string };

export interface SidebarDropPreviewPlacement {
  parentKey: string;
  beforeItemKey: string | null;
}

interface DropPreviewInput {
  activeThread: ThreadListEntry;
  compareThreads: ThreadComparator | undefined;
  compareSectionThreads?: (sectionId: string) => ThreadComparator;
  draftThreadIds: ReadonlySet<string>;
  pinnedRootNodes: readonly ProjectThreadNode[];
  sections: readonly SidebarSectionDefinition[];
  target: SidebarDropPreviewTarget;
  threads: readonly ThreadListEntry[];
}

export function getSidebarItemKey(item: ProjectThreadItem): string {
  return item.kind === "thread"
    ? `thread:${item.node.thread.id}`
    : `section:${item.group.key}`;
}

export function getSidebarNestParentKey(parentThreadId: string): string {
  return `nest:${parentThreadId}`;
}

function wrapThreadNodes(
  nodes: readonly ProjectThreadNode[],
): ProjectThreadItem[] {
  return nodes.map((node) => ({ kind: "thread", node }));
}

function locateThreadNode(
  roots: readonly ProjectThreadItem[],
  threadId: string,
): ProjectThreadNode | null {
  const stack: ProjectThreadItem[] = [...roots];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.kind === "thread") {
      if (current.node.thread.id === threadId) {
        return current.node;
      }
      for (const child of current.node.children) {
        stack.push(child);
      }
    } else {
      for (const entry of current.group.items) {
        stack.push(entry);
      }
    }
  }
  return null;
}

function replaceOrAppendThread(
  pool: readonly ThreadListEntry[],
  replacement: ThreadListEntry,
): ThreadListEntry[] {
  const updated: ThreadListEntry[] = [];
  for (const thread of pool) {
    if (thread.id !== replacement.id) {
      updated.push(thread);
    }
  }
  updated.push(replacement);
  return updated;
}

function findFollowingSiblingKey(
  siblings: readonly ProjectThreadItem[],
  threadId: string,
): string | null {
  for (let idx = 0; idx < siblings.length; idx += 1) {
    const item = siblings[idx];
    if (item && item.kind === "thread" && item.node.thread.id === threadId) {
      const following = siblings[idx + 1];
      return following ? getSidebarItemKey(following) : null;
    }
  }
  return null;
}

function resolvePinnedPreview(
  input: DropPreviewInput,
  parentKey: string,
  pinnedItems: readonly ProjectThreadItem[],
): SidebarDropPreviewPlacement {
  const simulated = buildPinnedSidebarState({
    draftThreadIds: input.draftThreadIds,
    threads: replaceOrAppendThread(
      getProjectThreadItemDescendants(pinnedItems),
      {
        ...input.activeThread,
        parentThreadId: null,
        pinnedAt: Number.MAX_SAFE_INTEGER,
        pinSortKey: null,
      },
    ),
  });
  return {
    parentKey,
    beforeItemKey: findFollowingSiblingKey(
      wrapThreadNodes(simulated.rootNodes),
      input.activeThread.id,
    ),
  };
}

function resolveGroupPreview(
  input: DropPreviewInput,
  parentKey: string,
  items: readonly ProjectThreadItem[],
): SidebarDropPreviewPlacement {
  const simulated = buildProjectThreadGroups(
    replaceOrAppendThread(getProjectThreadItemDescendants(items), {
      ...input.activeThread,
      parentThreadId: null,
    }),
    input.compareThreads,
    input.draftThreadIds,
  );
  return {
    parentKey,
    beforeItemKey: findFollowingSiblingKey(simulated, input.activeThread.id),
  };
}

function resolveNestPreview(
  input: DropPreviewInput,
  parentThreadId: string,
  pinnedItems: readonly ProjectThreadItem[],
): SidebarDropPreviewPlacement {
  const parentKey = getSidebarNestParentKey(parentThreadId);
  const parentIsPinned = locateThreadNode(pinnedItems, parentThreadId) !== null;

  const projectedTree = parentIsPinned
    ? wrapThreadNodes(
        buildPinnedSidebarState({
          draftThreadIds: input.draftThreadIds,
          threads: replaceOrAppendThread(
            getProjectThreadItemDescendants(pinnedItems),
            {
              ...input.activeThread,
              parentThreadId,
              pinnedAt: null,
            },
          ),
        }).rootNodes,
      )
    : buildSectionThreadList(
        replaceOrAppendThread(input.threads, {
          ...input.activeThread,
          parentThreadId,
        }),
        input.compareThreads,
        input.sections,
        input.draftThreadIds,
        input.compareSectionThreads,
      );

  const parentNode = locateThreadNode(projectedTree, parentThreadId);
  return {
    parentKey,
    beforeItemKey: parentNode
      ? findFollowingSiblingKey(parentNode.children, input.activeThread.id)
      : null,
  };
}

function resolveContainerPreview(
  input: DropPreviewInput,
  parentKey: string,
  sectionId: string | null,
): SidebarDropPreviewPlacement {
  const projected = buildSectionThreadList(
    replaceOrAppendThread(input.threads, {
      ...input.activeThread,
      parentThreadId: null,
      sectionId,
    }),
    input.compareThreads,
    input.sections,
    input.draftThreadIds,
    input.compareSectionThreads,
  );

  let siblings: readonly ProjectThreadItem[];
  if (parentKey === CHRONOLOGICAL_CONTAINER_ID) {
    siblings = projected.filter((entry) => entry.kind !== "section");
  } else {
    const section = projected.find(
      (entry) => entry.kind === "section" && entry.group.key === parentKey,
    );
    siblings = section && section.kind === "section" ? section.group.items : [];
  }

  return {
    parentKey,
    beforeItemKey: findFollowingSiblingKey(siblings, input.activeThread.id),
  };
}

export function resolveSidebarDropPreviewPlacement(
  input: DropPreviewInput,
): SidebarDropPreviewPlacement {
  const pinnedItems = wrapThreadNodes(input.pinnedRootNodes);
  const { target } = input;

  switch (target.kind) {
    case "pinned":
      return resolvePinnedPreview(input, target.parentKey, pinnedItems);
    case "group":
      return resolveGroupPreview(input, target.parentKey, target.items);
    case "nest":
      return resolveNestPreview(input, target.parentThreadId, pinnedItems);
    case "container":
      return resolveContainerPreview(input, target.parentKey, target.sectionId);
  }
}
