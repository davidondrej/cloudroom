import type { ThreadListEntry } from "@cloudroom/domain";
import { compareCodepoint } from "../codepoint-compare.js";
import {
  getCollapsedChildActivity,
  type CollapsedChildActivity,
} from "../thread/thread-activity.js";
import { buildSectionKey } from "./sectionKeys.js";

interface ProjectThreadNodeStats {
  childCount: number;
  childActivity: CollapsedChildActivity;
}

export interface ProjectThreadNode {
  thread: ThreadListEntry;
  children: ProjectThreadItem[];
  depth: number;
  stats: ProjectThreadNodeStats;
}

export interface SidebarSectionDefinition {
  id: string;
  name: string;
}

export interface SidebarSectionGroup {
  id: string;
  key: string;
  name: string;
  items: ProjectThreadItem[];
  threadCount: number;
  activity: CollapsedChildActivity;
}

export type ProjectThreadItem =
  | { kind: "thread"; node: ProjectThreadNode }
  | { kind: "section"; group: SidebarSectionGroup };

export const CHRONOLOGICAL_CONTAINER_ID = "chronological";

type ThreadItemComparator = (
  left: ProjectThreadItem,
  right: ProjectThreadItem,
) => number;

export type ThreadComparator = ((
  left: ThreadListEntry,
  right: ThreadListEntry,
) => number) & {
  compareItems?: ThreadItemComparator;
};

type SidebarProjectThreadShape = Pick<
  ThreadListEntry,
  "originKind" | "visibility"
>;

interface BuildThreadNodeArgs {
  ancestorThreadIds: ReadonlySet<string>;
  childrenByParentId: ReadonlyMap<string, readonly ThreadListEntry[]>;
  compareThreads: ThreadComparator;
  depth: number;
  draftThreadIds: ReadonlySet<string>;
  thread: ThreadListEntry;
  visitedThreadIds: Set<string>;
}

export function compareByCreatedAtDescending(
  left: ThreadListEntry,
  right: ThreadListEntry,
): number {
  const createdAtDelta = right.createdAt - left.createdAt;
  if (createdAtDelta !== 0) {
    return createdAtDelta;
  }

  return compareCodepoint(left.id, right.id);
}

function compareByLatestAttentionAtDescending(
  left: ThreadListEntry,
  right: ThreadListEntry,
): number {
  const latestAttentionAtDelta =
    right.latestAttentionAt - left.latestAttentionAt;
  if (latestAttentionAtDelta !== 0) {
    return latestAttentionAtDelta;
  }

  return compareByCreatedAtDescending(left, right);
}

export function isThreadRunning(
  thread: Pick<ThreadListEntry, "status">,
): boolean {
  return thread.status === "active" || thread.status === "starting";
}

/** Working threads sort first. An imported chat is `starting` for a moment too, with an old date and no purpose yet: it keeps its place (#4669). */
export function sortsAsRunning(thread: ThreadListEntry): boolean {
  const importing =
    thread.status === "starting" &&
    !thread.purpose &&
    thread.executionTarget !== "cloud" &&
    thread.updatedAt - thread.latestAttentionAt > 3_600_000;
  return isThreadRunning(thread) && !importing;
}

export function compareStandardThreads(
  left: ThreadListEntry,
  right: ThreadListEntry,
): number {
  const leftIsActive = sortsAsRunning(left);
  const rightIsActive = sortsAsRunning(right);

  if (leftIsActive !== rightIsActive) {
    return leftIsActive ? -1 : 1;
  }

  if (leftIsActive) {
    return compareByCreatedAtDescending(left, right);
  }

  return compareByLatestAttentionAtDescending(left, right);
}

function getNodeAndDescendantThreads(
  node: ProjectThreadNode,
): ThreadListEntry[] {
  return [node.thread, ...getProjectThreadItemDescendants(node.children)];
}

export function getProjectThreadItemDescendants(
  items: readonly ProjectThreadItem[],
): ThreadListEntry[] {
  return items.flatMap((item) => {
    switch (item.kind) {
      case "thread":
        return getNodeAndDescendantThreads(item.node);
      case "section":
        return getProjectThreadItemDescendants(item.group.items);
    }
  });
}

function buildStatsForHiddenThreads(
  threads: readonly ThreadListEntry[],
  draftThreadIds: ReadonlySet<string>,
): ProjectThreadNodeStats {
  return {
    childCount: threads.length,
    childActivity: getCollapsedChildActivity(threads, draftThreadIds),
  };
}

// Sidebar rows are memoized on their node. Every thread-list update rebuilds
// the tree, so hand back the previous node (and item) for a thread when nothing
// in it changed. Then an agent event redraws only the rows it touched.
const previousNodeByThread = new WeakMap<ThreadListEntry, ProjectThreadNode>();
const itemByNode = new WeakMap<ProjectThreadNode, ProjectThreadItem>();

function hasSameEntries<T extends object>(left: T, right: T): boolean {
  const keys = Object.keys(left) as (keyof T)[];
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  );
}

function reuseUnchangedNode(node: ProjectThreadNode): ProjectThreadNode {
  const previous = previousNodeByThread.get(node.thread);
  if (
    previous !== undefined &&
    previous.depth === node.depth &&
    previous.stats.childCount === node.stats.childCount &&
    hasSameEntries(previous.stats.childActivity, node.stats.childActivity) &&
    hasSameEntries(previous.children, node.children)
  ) {
    return previous;
  }
  previousNodeByThread.set(node.thread, node);
  return node;
}

function buildThreadItem(node: ProjectThreadNode): ProjectThreadItem {
  let item = itemByNode.get(node);
  if (item === undefined) {
    item = { kind: "thread", node };
    itemByNode.set(node, item);
  }
  return item;
}

function buildSortedItems(
  nodes: ProjectThreadNode[],
  compareThreads: ThreadComparator,
): ProjectThreadItem[] {
  nodes.sort((left, right) => compareThreads(left.thread, right.thread));
  return nodes.map(buildThreadItem);
}

function buildThreadNode({
  ancestorThreadIds,
  childrenByParentId,
  compareThreads,
  depth,
  draftThreadIds,
  thread,
  visitedThreadIds,
}: BuildThreadNodeArgs): ProjectThreadNode {
  visitedThreadIds.add(thread.id);
  const nextAncestorThreadIds = new Set(ancestorThreadIds);
  nextAncestorThreadIds.add(thread.id);
  const childNodes: ProjectThreadNode[] = [];

  for (const childThread of childrenByParentId.get(thread.id) ?? []) {
    if (nextAncestorThreadIds.has(childThread.id)) continue;
    if (visitedThreadIds.has(childThread.id)) continue;

    childNodes.push(
      buildThreadNode({
        ancestorThreadIds: nextAncestorThreadIds,
        childrenByParentId,
        compareThreads,
        depth: depth + 1,
        draftThreadIds,
        thread: childThread,
        visitedThreadIds,
      }),
    );
  }

  const children = buildSortedItems(childNodes, compareThreads);
  return reuseUnchangedNode({
    thread,
    children,
    depth,
    stats: buildStatsForHiddenThreads(
      getProjectThreadItemDescendants(children),
      draftThreadIds,
    ),
  });
}

function isRootThread(
  thread: ThreadListEntry,
  projectThreadIds: ReadonlySet<string>,
): boolean {
  return (
    thread.parentThreadId === null ||
    !projectThreadIds.has(thread.parentThreadId)
  );
}

export function createSidebarProjectIdResolver(
  threadById: ReadonlyMap<string, ThreadListEntry>,
): (thread: ThreadListEntry) => string {
  const sidebarProjectIdByThreadId = new Map<string, string>();
  return (thread) => {
    const cached = sidebarProjectIdByThreadId.get(thread.id);
    if (cached !== undefined) {
      return cached;
    }
    const chain: ThreadListEntry[] = [thread];
    const visitedThreadIds = new Set<string>([thread.id]);
    let current = thread;
    let resolved: string | undefined;
    while (current.parentThreadId !== null) {
      const parent = threadById.get(current.parentThreadId);
      if (parent === undefined || visitedThreadIds.has(parent.id)) {
        break;
      }
      const parentResolved = sidebarProjectIdByThreadId.get(parent.id);
      if (parentResolved !== undefined) {
        resolved = parentResolved;
        break;
      }
      visitedThreadIds.add(parent.id);
      chain.push(parent);
      current = parent;
    }
    const sidebarProjectId = resolved ?? current.projectId;
    for (const member of chain) {
      sidebarProjectIdByThreadId.set(member.id, sidebarProjectId);
    }
    return sidebarProjectId;
  };
}

export function resolveSidebarProjectId(
  thread: ThreadListEntry,
  threadById: ReadonlyMap<string, ThreadListEntry>,
): string {
  return createSidebarProjectIdResolver(threadById)(thread);
}

export function buildProjectThreadGroups(
  allProjectThreads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator = compareStandardThreads,
  draftThreadIds: ReadonlySet<string> = new Set(),
): ProjectThreadItem[] {
  return buildThreadTreeItems(
    allProjectThreads,
    compareThreads,
    draftThreadIds,
  );
}

function buildThreadTreeItems(
  allThreads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator,
  draftThreadIds: ReadonlySet<string>,
): ProjectThreadItem[] {
  const projectThreads = allThreads.filter(isSidebarProjectThread);
  const projectThreadIds = new Set(projectThreads.map((thread) => thread.id));
  const childrenByParentId = new Map<string, ThreadListEntry[]>();

  for (const thread of projectThreads) {
    if (thread.parentThreadId === null) continue;
    if (!projectThreadIds.has(thread.parentThreadId)) continue;

    const children = childrenByParentId.get(thread.parentThreadId);
    if (children) {
      children.push(thread);
    } else {
      childrenByParentId.set(thread.parentThreadId, [thread]);
    }
  }

  const visitedThreadIds = new Set<string>();
  const rootNodes: ProjectThreadNode[] = [];

  for (const thread of projectThreads) {
    if (!isRootThread(thread, projectThreadIds)) continue;
    if (visitedThreadIds.has(thread.id)) continue;

    rootNodes.push(
      buildThreadNode({
        ancestorThreadIds: new Set(),
        childrenByParentId,
        compareThreads,
        depth: 0,
        draftThreadIds,
        thread,
        visitedThreadIds,
      }),
    );
  }

  for (const thread of projectThreads) {
    if (visitedThreadIds.has(thread.id)) continue;

    rootNodes.push(
      buildThreadNode({
        ancestorThreadIds: new Set(),
        childrenByParentId,
        compareThreads,
        depth: 0,
        draftThreadIds,
        thread,
        visitedThreadIds,
      }),
    );
  }

  return buildSortedItems(rootNodes, compareThreads);
}

export function buildChronologicalThreadList(
  allThreads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator = compareStandardThreads,
  draftThreadIds: ReadonlySet<string> = new Set(),
): ProjectThreadItem[] {
  return buildThreadTreeItems(allThreads, compareThreads, draftThreadIds);
}

export function buildSectionThreadList(
  allThreads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator = compareStandardThreads,
  sections: readonly SidebarSectionDefinition[] = [],
  draftThreadIds: ReadonlySet<string> = new Set(),
  compareSectionThreads?: (sectionId: string) => ThreadComparator,
): ProjectThreadItem[] {
  return bucketIntoSections(
    buildChronologicalThreadList(allThreads, compareThreads, draftThreadIds),
    CHRONOLOGICAL_CONTAINER_ID,
    compareThreads,
    sections,
    draftThreadIds,
    compareSectionThreads,
  );
}

export function isSidebarProjectThread(
  thread: SidebarProjectThreadShape,
): boolean {
  return thread.visibility !== "hidden";
}

function getItemOrderingThread(
  item: ProjectThreadItem,
  compareThreads: ThreadComparator,
): ThreadListEntry | null {
  switch (item.kind) {
    case "thread":
      return item.node.thread;
    case "section": {
      const descendants = getProjectThreadItemDescendants(item.group.items);
      if (descendants.length === 0) {
        return null;
      }
      return descendants.reduce((first, thread) =>
        compareThreads(thread, first) < 0 ? thread : first,
      );
    }
  }
}

export function getSidebarDndItemId(item: ProjectThreadItem): string {
  switch (item.kind) {
    case "thread":
      return item.node.thread.id;
    case "section":
      return item.group.key;
  }
}

function orderSiblingItems(
  items: readonly ProjectThreadItem[],
  compareThreads: ThreadComparator,
): ProjectThreadItem[] {
  const decorated = items.map((item) => ({
    item,
    isSection: item.kind === "section",
  }));
  decorated.sort((left, right) => {
    if (left.isSection !== right.isSection) {
      return left.isSection ? -1 : 1;
    }
    return compareSiblingItems(left.item, right.item, compareThreads);
  });
  return decorated.map((entry) => entry.item);
}

function getItemFallbackSortLabel(item: ProjectThreadItem): string {
  switch (item.kind) {
    case "thread":
      return item.node.thread.id;
    case "section":
      return item.group.name;
  }
}

function compareSiblingItems(
  left: ProjectThreadItem,
  right: ProjectThreadItem,
  compareThreads: ThreadComparator,
): number {
  if (compareThreads.compareItems) {
    return compareThreads.compareItems(left, right);
  }

  const leftThread = getItemOrderingThread(left, compareThreads);
  const rightThread = getItemOrderingThread(right, compareThreads);
  if (leftThread && rightThread) {
    return compareThreads(leftThread, rightThread);
  }
  if (leftThread || rightThread) {
    return leftThread ? -1 : 1;
  }
  return compareCodepoint(
    getItemFallbackSortLabel(left),
    getItemFallbackSortLabel(right),
  );
}

function buildSectionGroup(
  containerId: string,
  section: SidebarSectionDefinition,
  items: ProjectThreadItem[],
  draftThreadIds: ReadonlySet<string>,
): SidebarSectionGroup {
  const descendantThreads = getProjectThreadItemDescendants(items);
  return {
    id: section.id,
    key: buildSectionKey(containerId, section.id),
    name: section.name,
    items,
    threadCount: descendantThreads.length,
    activity: getCollapsedChildActivity(descendantThreads, draftThreadIds),
  };
}

function bucketIntoSections(
  items: readonly ProjectThreadItem[],
  containerId: string,
  compareThreads: ThreadComparator = compareStandardThreads,
  sections: readonly SidebarSectionDefinition[] = [],
  draftThreadIds: ReadonlySet<string> = new Set(),
  compareSectionThreads?: (sectionId: string) => ThreadComparator,
): ProjectThreadItem[] {
  const sectionDefinitionsById = new Map<string, SidebarSectionDefinition>();
  const orderedSections: SidebarSectionDefinition[] = [];
  for (const section of sections) {
    if (sectionDefinitionsById.has(section.id)) {
      continue;
    }
    sectionDefinitionsById.set(section.id, section);
    orderedSections.push(section);
  }

  const itemsBySectionId = new Map<string, ProjectThreadItem[]>();
  for (const section of orderedSections) {
    itemsBySectionId.set(section.id, []);
  }
  const looseItems: ProjectThreadItem[] = [];

  for (const item of items) {
    const orderingThread = getItemOrderingThread(item, compareThreads);
    const sectionId = orderingThread?.sectionId;
    if (!sectionId) {
      looseItems.push(item);
      continue;
    }

    let sectionItems = itemsBySectionId.get(sectionId);
    if (!sectionItems) {
      const fallbackSection = { id: sectionId, name: "Section" };
      sectionDefinitionsById.set(sectionId, fallbackSection);
      orderedSections.push(fallbackSection);
      sectionItems = [];
      itemsBySectionId.set(sectionId, sectionItems);
    }
    sectionItems.push(item);
  }

  const sectionItemsByName = orderedSections.map(
    (section): ProjectThreadItem => {
      const children = orderSiblingItems(
        itemsBySectionId.get(section.id) ?? [],
        compareSectionThreads?.(section.id) ?? compareThreads,
      );
      return {
        kind: "section",
        group: buildSectionGroup(
          containerId,
          section,
          children,
          draftThreadIds,
        ),
      };
    },
  );
  const sectionItems = compareThreads.compareItems
    ? orderSiblingItems(sectionItemsByName, compareThreads)
    : sectionItemsByName;
  const orderedLooseItems = orderSiblingItems(looseItems, compareThreads);
  return [...sectionItems, ...orderedLooseItems];
}

export interface ProjectThreadItemRowCountContext {
  collapsedThreadIds: ReadonlySet<string>;
  collapsedSectionKeys: ReadonlySet<string>;
}

function countThreadNodeRows(
  node: ProjectThreadNode,
  context: ProjectThreadItemRowCountContext,
): number {
  if (
    node.children.length === 0 ||
    context.collapsedThreadIds.has(node.thread.id)
  ) {
    return 1;
  }
  return node.children.reduce(
    (total, child) => total + countProjectThreadItemRows(child, context),
    1,
  );
}

export function countProjectThreadItemRows(
  item: ProjectThreadItem,
  context: ProjectThreadItemRowCountContext,
): number {
  switch (item.kind) {
    case "thread":
      return countThreadNodeRows(item.node, context);
    case "section":
      if (context.collapsedSectionKeys.has(item.group.key)) {
        return 1;
      }
      return item.group.items.reduce(
        (total, child) => total + countProjectThreadItemRows(child, context),
        1,
      );
  }
}

export function projectThreadItemContainsThread(
  item: ProjectThreadItem,
  threadId: string,
): boolean {
  switch (item.kind) {
    case "thread":
      return (
        item.node.thread.id === threadId ||
        item.node.children.some((child) =>
          projectThreadItemContainsThread(child, threadId),
        )
      );
    case "section":
      return item.group.items.some((child) =>
        projectThreadItemContainsThread(child, threadId),
      );
  }
}

interface ProjectThreadItemNavigationEntry {
  threadId: string;
  projectId: string;
  isChild: boolean;
}

function collectThreadNodeNavigationEntries(
  node: ProjectThreadNode,
  context: ProjectThreadItemRowCountContext,
  entries: ProjectThreadItemNavigationEntry[],
): void {
  entries.push({
    threadId: node.thread.id,
    projectId: node.thread.projectId,
    isChild: node.thread.parentThreadId !== null,
  });
  if (
    node.children.length === 0 ||
    context.collapsedThreadIds.has(node.thread.id)
  ) {
    return;
  }
  for (const child of node.children) {
    collectProjectThreadItemNavigationEntriesInto(child, context, entries);
  }
}

function collectProjectThreadItemNavigationEntriesInto(
  item: ProjectThreadItem,
  context: ProjectThreadItemRowCountContext,
  entries: ProjectThreadItemNavigationEntry[],
): void {
  switch (item.kind) {
    case "thread":
      collectThreadNodeNavigationEntries(item.node, context, entries);
      return;
    case "section":
      if (context.collapsedSectionKeys.has(item.group.key)) {
        return;
      }
      for (const child of item.group.items) {
        collectProjectThreadItemNavigationEntriesInto(child, context, entries);
      }
      return;
  }
}

export function collectProjectThreadItemNavigationEntries(
  item: ProjectThreadItem,
  context: ProjectThreadItemRowCountContext,
): ProjectThreadItemNavigationEntry[] {
  const entries: ProjectThreadItemNavigationEntry[] = [];
  collectProjectThreadItemNavigationEntriesInto(item, context, entries);
  return entries;
}
