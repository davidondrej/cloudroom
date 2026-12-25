import type { Host, ThreadListEntry } from "@cloudroom/domain";
import {
  getCollapsedChildActivity,
  type CollapsedChildActivity,
} from "../thread/activity.js";

export const CHRONOLOGICAL_CONTAINER_ID = "chronological";
export const NO_MACHINE_GROUP_KEY = "no-machine";
const IMPORTED_CHAT_AGE_MS = 60 * 60 * 1000;

export interface ProjectThreadNode {
  children: ProjectThreadItem[];
  depth: number;
  /** All descendants, without the node's own thread. */
  stats: { childActivity: CollapsedChildActivity; childCount: number };
  thread: ThreadListEntry;
}

export interface SidebarSectionDefinition {
  id: string;
  name: string;
}

export interface SidebarSectionGroup extends SidebarSectionDefinition {
  activity: CollapsedChildActivity;
  items: ProjectThreadItem[];
  key: string;
  threadCount: number;
}

export type ProjectThreadItem =
  | { kind: "thread"; node: ProjectThreadNode }
  | { group: SidebarSectionGroup; kind: "section" };

type ThreadItemComparator = (
  left: ProjectThreadItem,
  right: ProjectThreadItem,
) => number;

export type ThreadComparator = ((
  left: ThreadListEntry,
  right: ThreadListEntry,
) => number) & { compareItems?: ThreadItemComparator };

// Comparators

export function compareCodepoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareByCreatedAtDescending(
  left: ThreadListEntry,
  right: ThreadListEntry,
): number {
  return (
    right.createdAt - left.createdAt || compareCodepoint(left.id, right.id)
  );
}

export function isThreadRunning({
  status,
}: Pick<ThreadListEntry, "status">): boolean {
  return status === "active" || status === "starting";
}

/** Imported chats are `starting` for a moment, with an old date. They keep their place (#4669). */
export function sortsAsRunning(thread: ThreadListEntry): boolean {
  const isImportedChat =
    thread.status === "starting" &&
    !thread.purpose &&
    thread.executionTarget !== "cloud" &&
    thread.updatedAt - thread.latestAttentionAt > IMPORTED_CHAT_AGE_MS;
  return isThreadRunning(thread) && !isImportedChat;
}

export function compareStandardThreads(
  left: ThreadListEntry,
  right: ThreadListEntry,
): number {
  const isRunning = sortsAsRunning(left);
  if (isRunning !== sortsAsRunning(right)) return isRunning ? -1 : 1;
  return (
    (isRunning ? 0 : right.latestAttentionAt - left.latestAttentionAt) ||
    compareByCreatedAtDescending(left, right)
  );
}

const byThread =
  (compare: ThreadComparator): ThreadItemComparator =>
  (left, right) =>
    left.kind === "thread" && right.kind === "thread"
      ? compare(left.node.thread, right.node.thread)
      : 0;

/** Only sections and what is directly in or below them use `compareItems`. */
const byItem = (compare: ThreadComparator): ThreadItemComparator =>
  compare.compareItems ?? byThread(compare);

// Tree

function groupBy<Value, Key>(
  values: Iterable<Value>,
  keyOf: (value: Value) => Key,
): Map<Key, Value[]> {
  const groups = new Map<Key, Value[]>();
  for (const value of values) {
    const key = keyOf(value);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)?.push(value);
  }
  return groups;
}

/** The first entry of an id counts. */
function namesById(
  entries: readonly SidebarSectionDefinition[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const { id, name } of entries) if (!names.has(id)) names.set(id, name);
  return names;
}

export function getProjectThreadItemDescendants(
  items: readonly ProjectThreadItem[],
): ThreadListEntry[] {
  return items.flatMap((item) =>
    item.kind === "section"
      ? getProjectThreadItemDescendants(item.group.items)
      : [
          item.node.thread,
          ...getProjectThreadItemDescendants(item.node.children),
        ],
  );
}

// Speed trap: sidebar rows are memoized on their node, and every list update
// rebuilds the whole tree. Handing back the same node and item for unchanged
// threads makes an agent event redraw only the rows it touched.
const nodeByThread = new WeakMap<ThreadListEntry, ProjectThreadNode>();
const itemByNode = new WeakMap<ProjectThreadNode, ProjectThreadItem>();

function sameActivity(
  left: CollapsedChildActivity,
  right: CollapsedChildActivity,
): boolean {
  let key: keyof CollapsedChildActivity;
  for (key in left) if (left[key] !== right[key]) return false;
  return true;
}

function itemForThread(
  thread: ThreadListEntry,
  depth: number,
  children: ProjectThreadItem[],
  draftThreadIds?: ReadonlySet<string>,
): ProjectThreadItem {
  const descendants = getProjectThreadItemDescendants(children);
  const childActivity = getCollapsedChildActivity(descendants, draftThreadIds);
  let node = nodeByThread.get(thread);
  if (
    !node ||
    node.depth !== depth ||
    node.stats.childCount !== descendants.length ||
    node.children.length !== children.length ||
    node.children.some((child, index) => child !== children[index]) ||
    !sameActivity(node.stats.childActivity, childActivity)
  ) {
    const stats = { childActivity, childCount: descendants.length };
    node = { children, depth, stats, thread };
    nodeByThread.set(thread, node);
  }
  let item = itemByNode.get(node);
  if (!item) {
    item = { kind: "thread", node };
    itemByNode.set(node, item);
  }
  return item;
}

export function buildProjectThreadGroups(
  allProjectThreads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator = compareStandardThreads,
  draftThreadIds?: ReadonlySet<string>,
): ProjectThreadItem[] {
  const threads = allProjectThreads.filter(isSidebarProjectThread);
  const listedIds = new Set(threads.map(({ id }) => id));
  const isChild = ({ parentThreadId }: ThreadListEntry) =>
    parentThreadId !== null && listedIds.has(parentThreadId);
  const childrenByParent = groupBy(
    threads.filter(isChild),
    ({ parentThreadId }) => parentThreadId,
  );

  const placedIds = new Set<string>();
  const place = (
    candidates: readonly ThreadListEntry[],
    depth: number,
  ): ProjectThreadItem[] => {
    const items: ProjectThreadItem[] = [];
    for (const thread of candidates) {
      if (placedIds.has(thread.id)) continue;
      placedIds.add(thread.id);
      const children = place(childrenByParent.get(thread.id) ?? [], depth + 1);
      items.push(itemForThread(thread, depth, children, draftThreadIds));
    }
    return items.sort(byThread(compareThreads));
  };
  // The second pass finds only threads in a parent cycle: the first one becomes a root.
  const roots = place(
    threads.filter((thread) => !isChild(thread)),
    0,
  );
  return [...roots, ...place(threads, 0)].sort(byThread(compareThreads));
}

export const buildChronologicalThreadList = buildProjectThreadGroups;

// Sections

export function sectionKeyForThreadSection(
  containerId: string,
  sectionId: string | null | undefined,
): string | null {
  return sectionId ? `${containerId}::${sectionId}` : null;
}

export function buildSectionThreadList(
  allThreads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator = compareStandardThreads,
  sections: readonly SidebarSectionDefinition[] = [],
  draftThreadIds?: ReadonlySet<string>,
  compareSectionThreads?: (sectionId: string) => ThreadComparator,
): ProjectThreadItem[] {
  const itemsBySection = groupBy(
    buildProjectThreadGroups(allThreads, compareThreads, draftThreadIds),
    (item) => (item.kind === "thread" && item.node.thread.sectionId) || null,
  );
  const names = namesById(sections);
  for (const id of itemsBySection.keys()) {
    if (id !== null && !names.has(id)) names.set(id, "Section");
  }

  const groups = Array.from(names, ([id, name]): ProjectThreadItem => {
    const compare = compareSectionThreads?.(id) ?? compareThreads;
    const items = (itemsBySection.get(id) ?? []).sort(byItem(compare));
    const threads = getProjectThreadItemDescendants(items);
    const group: SidebarSectionGroup = {
      activity: getCollapsedChildActivity(threads, draftThreadIds),
      id,
      items,
      key: `${CHRONOLOGICAL_CONTAINER_ID}::${id}`,
      name,
      threadCount: threads.length,
    };
    return { kind: "section", group };
  });
  if (compareThreads.compareItems) groups.sort(compareThreads.compareItems);
  const looseItems = itemsBySection.get(null) ?? [];
  return [...groups, ...looseItems.sort(byItem(compareThreads))];
}

// Pinned threads and machines

export function buildPinnedSidebarState({
  draftThreadIds,
  threads,
}: {
  draftThreadIds?: ReadonlySet<string>;
  threads: readonly ThreadListEntry[];
}): { effectivePinnedThreadIds: Set<string>; rootNodes: ProjectThreadNode[] } {
  const childrenByParent = groupBy(threads, (thread) => thread.parentThreadId);
  const effectivePinnedThreadIds = new Set(
    threads.filter((thread) => thread.pinnedAt !== null).map(({ id }) => id),
  );
  // The loop also visits ids added on the way, each one once: safe in a parent cycle.
  for (const id of effectivePinnedThreadIds) {
    for (const child of childrenByParent.get(id) ?? []) {
      effectivePinnedThreadIds.add(child.id);
    }
  }

  const rootNodes = buildProjectThreadGroups(
    threads.filter(({ id }) => effectivePinnedThreadIds.has(id)),
    compareStandardThreads,
    draftThreadIds,
  )
    .flatMap((item) => (item.kind === "thread" ? [item.node] : []))
    .sort(
      ({ thread: left }, { thread: right }) =>
        (left.pinSortKey !== null && right.pinSortKey !== null
          ? compareCodepoint(left.pinSortKey, right.pinSortKey)
          : 0) ||
        (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0) ||
        compareByCreatedAtDescending(left, right),
    );
  return { effectivePinnedThreadIds, rootNodes };
}

export function buildMachineThreadGroups(
  threads: readonly ThreadListEntry[],
  hosts: readonly Host[],
): { key: string; label: string; threads: ThreadListEntry[] }[] {
  const threadsByKey = groupBy(
    threads,
    (thread) => thread.environmentHostId ?? NO_MACHINE_GROUP_KEY,
  );
  const labels = namesById(hosts);
  const unknownIds = [...threadsByKey.keys()]
    .filter((key) => key !== NO_MACHINE_GROUP_KEY && !labels.has(key))
    .sort((left, right) => left.localeCompare(right));
  for (const id of unknownIds) labels.set(id, "Unknown machine");
  if (!labels.has(NO_MACHINE_GROUP_KEY)) {
    labels.set(NO_MACHINE_GROUP_KEY, "No machine");
  }
  return Array.from(labels, ([key, label]) => ({
    key,
    label,
    threads: threadsByKey.get(key) ?? [],
  })).filter((group) => group.threads.length > 0);
}

// Project of a thread

export function isSidebarProjectThread({
  visibility,
}: Pick<ThreadListEntry, "originKind" | "visibility">): boolean {
  return visibility === "visible";
}

/**
 * A thread belongs to the project of its topmost reachable ancestor. The
 * resolver remembers answers, so a whole list costs one walk per thread.
 */
export function createSidebarProjectIdResolver(
  threadById: ReadonlyMap<string, ThreadListEntry>,
): (thread: ThreadListEntry) => string {
  const projectIds = new Map<string, string>();
  return (thread) => {
    const walkedIds = new Set<string>();
    let projectId = thread.projectId;
    let current: ThreadListEntry | undefined = thread;
    while (current && !walkedIds.has(current.id)) {
      const known = projectIds.get(current.id);
      projectId = known ?? current.projectId;
      if (known !== undefined) break;
      walkedIds.add(current.id);
      const parentId: string | null = current.parentThreadId;
      current = parentId === null ? undefined : threadById.get(parentId);
    }
    for (const id of walkedIds) projectIds.set(id, projectId);
    return projectId;
  };
}

export function resolveSidebarProjectId(
  thread: ThreadListEntry,
  threadById: ReadonlyMap<string, ThreadListEntry>,
): string {
  return createSidebarProjectIdResolver(threadById)(thread);
}

// Rows

export interface ProjectThreadItemRowCountContext {
  collapsedSectionKeys: ReadonlySet<string>;
  collapsedThreadIds: ReadonlySet<string>;
}

export function getSidebarDndItemId(item: ProjectThreadItem): string {
  return item.kind === "section" ? item.group.key : item.node.thread.id;
}

function visibleChildren(
  item: ProjectThreadItem,
  context: ProjectThreadItemRowCountContext,
): ProjectThreadItem[] {
  if (item.kind === "section") {
    return context.collapsedSectionKeys.has(item.group.key)
      ? []
      : item.group.items;
  }
  return context.collapsedThreadIds.has(item.node.thread.id)
    ? []
    : item.node.children;
}

export function countProjectThreadItemRows(
  item: ProjectThreadItem,
  context: ProjectThreadItemRowCountContext,
): number {
  return visibleChildren(item, context).reduce(
    (rows, child) => rows + countProjectThreadItemRows(child, context),
    1,
  );
}

export function projectThreadItemContainsThread(
  item: ProjectThreadItem,
  threadId: string,
): boolean {
  return getProjectThreadItemDescendants([item]).some(
    ({ id }) => id === threadId,
  );
}

export function collectProjectThreadItemNavigationEntries(
  item: ProjectThreadItem,
  context: ProjectThreadItemRowCountContext,
): { isChild: boolean; projectId: string; threadId: string }[] {
  const nested = visibleChildren(item, context).flatMap((child) =>
    collectProjectThreadItemNavigationEntries(child, context),
  );
  if (item.kind === "section") return nested;
  const { id, projectId, parentThreadId } = item.node.thread;
  return [
    { isChild: parentThreadId !== null, projectId, threadId: id },
    ...nested,
  ];
}
