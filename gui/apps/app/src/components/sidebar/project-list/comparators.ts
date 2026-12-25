import type { ThreadListEntry } from "@cloudroom/domain";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import {
  buildProjectThreadGroups,
  CHRONOLOGICAL_CONTAINER_ID,
  compareByCreatedAtDescending,
  compareStandardThreads,
  getCollapsedChildActivity,
  getProjectThreadItemDescendants,
  NO_MACHINE_GROUP_KEY,
  sectionKeyForThreadSection,
  sortsAsRunning,
  type ProjectThreadItem,
  type ThreadComparator,
} from "@cloudroom/client-core";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import {
  resolveThreadTitleDisplayText,
  type ThreadTitleMentionResources,
} from "@/components/thread/ThreadTitleMentions";
import type { ConnectionAwareQueryStatus } from "@/hooks/queries/connection-aware-query-state";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import type { ProjectThreadListState } from "../ProjectRow";
import type {
  CollapsibleSidebarSectionId,
  SidebarChronologicalSort,
  SidebarOrganizationMode,
  SidebarSectionId,
} from "../sidebarCollapsedAtoms";

export interface SelectedThreadExpansionQuery {
  organizationMode: SidebarOrganizationMode;
  isPinned: boolean;
  selectedThread: ThreadListEntry;
  sidebarProjectId: string;
  sidebarSectionId?: string | null;
}

export interface SelectedThreadExpansionTarget {
  sectionKey?: string;
  machineKey?: string;
  harnessKey?: string;
  projectId?: string;
  sidebarSectionId?: CollapsibleSidebarSectionId;
}

const STATIC_STATES: Record<"loading" | "unavailable", ProjectThreadListState> =
  {
    loading: { status: "loading" },
    unavailable: { status: "unavailable" },
  };
const NO_THREADS: ThreadListEntry[] = [];

// Same threads array and pinned count → same state object, so memoized
// project rows skip re-rendering when another project's thread changes.
const readyStateMemo = new WeakMap<
  ThreadListEntry[],
  Map<number, Extract<ProjectThreadListState, { status: "ready" }>>
>();

export function resolveProjectThreadListState(
  status: ConnectionAwareQueryStatus | undefined,
  threads: ThreadListEntry[] | undefined,
  pinnedCount = 0,
): ProjectThreadListState {
  if (status === "unavailable") return STATIC_STATES.unavailable;
  if (status !== "ready") return STATIC_STATES.loading;

  const entries = threads ?? NO_THREADS;
  let byCount = readyStateMemo.get(entries);
  if (!byCount) {
    byCount = new Map();
    readyStateMemo.set(entries, byCount);
  }
  const existing = byCount.get(pinnedCount);
  if (existing) return existing;

  const created: Extract<ProjectThreadListState, { status: "ready" }> =
    pinnedCount > 0
      ? { status: "ready", threads: entries, pinnedCount }
      : { status: "ready", threads: entries };
  byCount.set(pinnedCount, created);
  return created;
}

export function isCollapsibleSectionId(
  value: string,
): value is CollapsibleSidebarSectionId {
  return value === "pinned" || value === "threads";
}

export function stripIdFromList<T extends string>(items: T[], target: T): T[] {
  const index = items.indexOf(target);
  return index === -1
    ? items
    : items.slice(0, index).concat(items.slice(index + 1));
}

export function toggleIdInList(items: string[], target: string): string[] {
  return items.includes(target)
    ? stripIdFromList(items, target)
    : [...items, target];
}

export function sanitizeCollapsedSectionIds(
  ids: readonly CollapsibleSidebarSectionId[],
): CollapsibleSidebarSectionId[] {
  return Array.from(new Set(ids)).filter(isCollapsibleSectionId);
}

const EXPANSION_BY_MODE: Record<
  SidebarOrganizationMode,
  (q: SelectedThreadExpansionQuery) => SelectedThreadExpansionTarget
> = {
  machine: ({ selectedThread }) => ({
    machineKey: selectedThread.environmentHostId ?? NO_MACHINE_GROUP_KEY,
  }),
  harness: ({ selectedThread }) => ({
    harnessKey: selectedThread.providerId,
  }),
  chronological: ({ selectedThread, sidebarSectionId }) => {
    const effectiveSectionId =
      sidebarSectionId !== undefined
        ? sidebarSectionId
        : selectedThread.sectionId;
    const key = sectionKeyForThreadSection(
      CHRONOLOGICAL_CONTAINER_ID,
      effectiveSectionId,
    );
    return key ? { sectionKey: key } : { sidebarSectionId: "threads" };
  },
  project: ({ sidebarProjectId }) =>
    sidebarProjectId === PERSONAL_PROJECT_ID
      ? { sidebarSectionId: "threads" }
      : { projectId: sidebarProjectId },
};

export function getSelectedThreadSidebarExpansion(
  query: SelectedThreadExpansionQuery,
): SelectedThreadExpansionTarget {
  if (query.isPinned) {
    return { sidebarSectionId: "pinned" };
  }
  return EXPANSION_BY_MODE[query.organizationMode](query);
}

function displayLabelForThread(
  thread: ThreadListEntry,
  resources?: ThreadTitleMentionResources,
): string {
  const title = getThreadDisplayTitle(thread);
  return resources ? resolveThreadTitleDisplayText(title, resources) : title;
}

function itemTieBreakerKey(item: ProjectThreadItem): string {
  return item.kind === "thread"
    ? `0:${item.node.thread.id}`
    : `1:${item.group.key}`;
}

function createAlphabeticalComparator(
  sign: 1 | -1,
  resources?: ThreadTitleMentionResources,
): ThreadComparator {
  const compareEntries: ThreadComparator = (a, b) => {
    const labelDiff = displayLabelForThread(a, resources).localeCompare(
      displayLabelForThread(b, resources),
    );
    return sign * (labelDiff !== 0 ? labelDiff : a.id.localeCompare(b.id));
  };

  compareEntries.compareItems = (a, b) => {
    const leftText =
      a.kind === "section"
        ? a.group.name
        : displayLabelForThread(a.node.thread, resources);
    const rightText =
      b.kind === "section"
        ? b.group.name
        : displayLabelForThread(b.node.thread, resources);

    const textDiff = leftText.localeCompare(rightText);
    if (textDiff !== 0) return sign * textDiff;

    if (a.kind === "thread" && b.kind === "thread") {
      const idDiff = a.node.thread.id.localeCompare(b.node.thread.id);
      if (idDiff !== 0) return sign * idDiff;
    }

    const kindDiff = a.kind.localeCompare(b.kind);
    if (kindDiff !== 0) return sign * kindDiff;

    return sign * itemTieBreakerKey(a).localeCompare(itemTieBreakerKey(b));
  };

  return compareEntries;
}

export function getSidebarThreadComparator(
  sort: SidebarChronologicalSort,
  resources?: ThreadTitleMentionResources,
  direction: "default" | "ascending" | "descending" = "default",
): ThreadComparator {
  const mode = sort === "none" ? "updated" : sort;
  const natural = mode === "alpha" ? "ascending" : "descending";
  const sign: 1 | -1 =
    direction === "default" || direction === natural ? 1 : -1;

  if (mode === "alpha") {
    return createAlphabeticalComparator(sign, resources);
  }

  if (mode === "created") {
    return (a, b) => sign * compareByCreatedAtDescending(a, b);
  }

  return (a, b) => {
    const raw = compareStandardThreads(a, b);
    // Keep active/running threads pinned above idle ones even when sort direction flips.
    return sortsAsRunning(a) !== sortsAsRunning(b) ? raw : sign * raw;
  };
}

export function buildGroupSectionItem(
  id: string,
  key: SidebarSectionId,
  name: string,
  threads: readonly ThreadListEntry[],
  compareThreads: ThreadComparator,
  draftThreadIds: ReadonlySet<string>,
): Extract<ProjectThreadItem, { kind: "section" }> {
  const items = buildProjectThreadGroups(
    threads,
    compareThreads,
    draftThreadIds,
  );
  return {
    kind: "section",
    group: {
      id,
      key,
      name,
      items,
      threadCount: getProjectThreadItemDescendants(items).length,
      activity: getCollapsedChildActivity(threads, draftThreadIds),
    },
  };
}

export function describeSectionMutationError(
  error: unknown,
  fallbackMessage: string,
): string {
  if (
    error instanceof RoomHttpError &&
    error.code === "section_name_conflict"
  ) {
    return "Section name already exists.";
  }
  return getMutationErrorMessage({ error, fallbackMessage });
}
