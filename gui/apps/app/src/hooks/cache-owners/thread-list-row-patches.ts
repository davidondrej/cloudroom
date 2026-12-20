import { notifyManager, type QueryClient } from "@tanstack/react-query";
import {
  isMentionableHiddenThread,
  type Thread,
  type ThreadListEntry,
  type ThreadStatusChangeMetadata,
} from "@cloudroom/domain";
import type {
  SidebarBootstrapResponse,
  ThreadResponse,
  ThreadTimelineResponse,
  TimelineRow,
} from "@cloudroom/server-contract";
import { readCachedSidebarBootstrap } from "@/lib/sidebar-bootstrap-cache";
import {
  sidebarNavigationQueryKey,
  threadQueryKey,
  threadTimelineQueryKeyPrefix,
  threadsQueryKey,
  type ThreadListQueryFilters,
} from "../queries/query-keys";
import {
  applyToCachedThreadLists,
  getCachedThreadLists,
} from "./thread-list-cache-data";
import { parseThreadListQueryFilters } from "./thread-list-query-keys";

export type CachedThreadListsAndSidebarNavigationMapper = (
  threads: ThreadListEntry[],
) => ThreadListEntry[];

type SidebarProjectGroup = SidebarBootstrapResponse["projects"][number];

function transformProjectGroup(
  group: SidebarProjectGroup,
  mapper: CachedThreadListsAndSidebarNavigationMapper,
): SidebarProjectGroup {
  const nextThreads = mapper(group.threads);
  return nextThreads === group.threads
    ? group
    : { ...group, threads: nextThreads };
}

export function mapSidebarNavigationThreads(
  navigation: SidebarBootstrapResponse,
  mapper: CachedThreadListsAndSidebarNavigationMapper,
): SidebarBootstrapResponse {
  let projectsChanged = false;
  const projects = navigation.projects.map((group) => {
    const updated = transformProjectGroup(group, mapper);
    if (updated !== group) {
      projectsChanged = true;
    }
    return updated;
  });
  const personalProject = transformProjectGroup(
    navigation.personalProject,
    mapper,
  );
  const mentionableHiddenThreads =
    navigation.mentionableHiddenThreads === undefined
      ? undefined
      : mapper(navigation.mentionableHiddenThreads);

  if (
    !projectsChanged &&
    personalProject === navigation.personalProject &&
    mentionableHiddenThreads === navigation.mentionableHiddenThreads
  ) {
    return navigation;
  }

  return {
    ...navigation,
    personalProject,
    projects: projectsChanged ? projects : navigation.projects,
    ...(mentionableHiddenThreads !== undefined
      ? { mentionableHiddenThreads }
      : {}),
  };
}

export function applyToCachedSidebarNavigationThreads({
  mapper,
  queryClient,
}: {
  mapper: CachedThreadListsAndSidebarNavigationMapper;
  queryClient: QueryClient;
}): void {
  const key = sidebarNavigationQueryKey();
  const existing = queryClient.getQueryData<SidebarBootstrapResponse>(key);
  if (!existing) {
    return;
  }
  const next = mapSidebarNavigationThreads(existing, mapper);
  if (next !== existing) {
    queryClient.setQueryData<SidebarBootstrapResponse>(key, next);
  }
}

export function applyToCachedThreadListsAndSidebarNavigation(
  queryClient: QueryClient,
  mapper: CachedThreadListsAndSidebarNavigationMapper,
): void {
  applyToCachedThreadLists(queryClient, {
    mapper,
    queryKey: threadsQueryKey(),
  });
  applyToCachedSidebarNavigationThreads({ mapper, queryClient });
}

export function listSidebarNavigationThreads(
  navigation: SidebarBootstrapResponse,
): ThreadListEntry[] {
  const rows: ThreadListEntry[] = [];
  for (const group of navigation.projects) {
    rows.push(...group.threads);
  }
  rows.push(...navigation.personalProject.threads);
  return rows;
}

export function listSidebarMentionableThreads(
  navigation: SidebarBootstrapResponse,
): ThreadListEntry[] {
  const visible = listSidebarNavigationThreads(navigation);
  return navigation.mentionableHiddenThreads?.length
    ? [...visible, ...navigation.mentionableHiddenThreads]
    : visible;
}

export function getCachedSidebarNavigationThreads(
  queryClient: QueryClient,
): ThreadListEntry[] {
  const nav = queryClient.getQueryData<SidebarBootstrapResponse>(
    sidebarNavigationQueryKey(),
  );
  return nav ? listSidebarNavigationThreads(nav) : [];
}

export function getCachedSidebarMentionableThreads(
  queryClient: QueryClient,
): ThreadListEntry[] {
  const nav = queryClient.getQueryData<SidebarBootstrapResponse>(
    sidebarNavigationQueryKey(),
  );
  return nav ? listSidebarMentionableThreads(nav) : [];
}

export function findSidebarNavigationThreadPlaceholder(
  queryClient: QueryClient,
  threadId: string,
): ThreadListEntry | undefined {
  if (!threadId) {
    return undefined;
  }
  const liveMatch = getCachedSidebarMentionableThreads(queryClient).find(
    (entry) => entry.id === threadId,
  );
  if (liveMatch !== undefined) {
    return liveMatch;
  }
  const persisted = readCachedSidebarBootstrap();
  return persisted
    ? listSidebarMentionableThreads(persisted).find(
        (entry) => entry.id === threadId,
      )
    : undefined;
}

export function updateCachedThread(
  queryClient: QueryClient,
  threadId: string,
  updater: (thread: ThreadResponse) => ThreadResponse,
): void {
  queryClient.setQueryData<ThreadResponse>(
    threadQueryKey(threadId),
    (current) => (current ? updater(current) : current),
  );
}

function threadBelongsInFilteredList(
  thread: Thread,
  filters: ThreadListQueryFilters | undefined,
): boolean {
  if (!filters || thread.visibility === "hidden") {
    return false;
  }
  if (filters.archived !== (thread.archivedAt != null)) {
    return false;
  }
  if (filters.projectId && thread.projectId !== filters.projectId) {
    return false;
  }
  if (
    filters.hasParent !== undefined &&
    (thread.parentThreadId !== null) !== filters.hasParent
  ) {
    return false;
  }
  if (
    filters.parentThreadId !== undefined &&
    thread.parentThreadId !== filters.parentThreadId
  ) {
    return false;
  }
  if (
    filters.sourceThreadId !== undefined &&
    thread.sourceThreadId !== filters.sourceThreadId
  ) {
    return false;
  }
  if (
    filters.originKind !== undefined &&
    thread.originKind !== filters.originKind
  ) {
    return false;
  }
  return true;
}

function buildOptimisticListEntry(thread: ThreadResponse): ThreadListEntry {
  const queuedWork: ThreadListEntry["queuedWork"] =
    thread.queuedMessageCount > 0 ? "waiting" : "none";
  return {
    ...thread,
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activeGoalCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    environmentBranchName: null,
    environmentHostId: null,
    environmentIsWorktree: null,
    environmentName: null,
    environmentPath: null,
    environmentProviderId: null,
    environmentWorkspaceDisplayKind: "other",
    hasPendingInteraction: false,
    pinSortKey: null,
    queuedWork,
    runtime: thread.runtime,
  };
}

export function optimisticallyInsertThread(
  queryClient: QueryClient,
  thread: ThreadResponse,
): void {
  const candidateRow = buildOptimisticListEntry(thread);
  const prependOrMerge = (rows: ThreadListEntry[]): ThreadListEntry[] => {
    const existingIndex = rows.findIndex((item) => item.id === thread.id);
    if (existingIndex === -1) {
      return [candidateRow, ...rows];
    }
    const prior = rows[existingIndex]!;
    const mergedRow = {
      ...prior,
      queuedWork:
        prior.queuedWork === "none"
          ? candidateRow.queuedWork
          : prior.queuedWork,
    };
    const next = rows.slice();
    next[existingIndex] = mergedRow;
    return next;
  };

  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    if (!Array.isArray(data)) {
      continue;
    }
    if (
      !threadBelongsInFilteredList(
        thread,
        parseThreadListQueryFilters(queryKey),
      )
    ) {
      continue;
    }
    queryClient.setQueryData<ThreadListEntry[]>(queryKey, prependOrMerge(data));
  }

  if (
    thread.archivedAt !== null ||
    (thread.visibility === "hidden" && !isMentionableHiddenThread(thread))
  ) {
    return;
  }

  queryClient.setQueryData<SidebarBootstrapResponse>(
    sidebarNavigationQueryKey(),
    (nav) => {
      if (!nav) {
        return nav;
      }
      if (isMentionableHiddenThread(thread)) {
        return {
          ...nav,
          mentionableHiddenThreads: prependOrMerge(
            nav.mentionableHiddenThreads ?? [],
          ),
        };
      }
      const patchGroup = (group: SidebarProjectGroup) =>
        group.id === thread.projectId
          ? transformProjectGroup(group, prependOrMerge)
          : group;
      return {
        ...nav,
        personalProject: patchGroup(nav.personalProject),
        projects: nav.projects.map(patchGroup),
      };
    },
  );
}

function rewriteCachedTimelineRows(
  queryClient: QueryClient,
  threadId: string,
  rewrite: (rows: readonly TimelineRow[]) => readonly TimelineRow[] | null,
): void {
  const entries = queryClient.getQueriesData<ThreadTimelineResponse>({
    queryKey: threadTimelineQueryKeyPrefix(threadId),
  });
  for (const [key, page] of entries) {
    if (!page) {
      continue;
    }
    const nextRows = rewrite(page.rows);
    if (nextRows === null) {
      continue;
    }
    queryClient.setQueryData<ThreadTimelineResponse>(key, {
      ...page,
      rows: Array.from(nextRows),
    });
  }
}

export function insertOptimisticTimelineRow(
  queryClient: QueryClient,
  threadId: string,
  row: TimelineRow,
): void {
  rewriteCachedTimelineRows(queryClient, threadId, (rows) => [...rows, row]);
}

export function removeOptimisticTimelineRow(
  queryClient: QueryClient,
  threadId: string,
  rowId: string,
): void {
  rewriteCachedTimelineRows(queryClient, threadId, (rows) => {
    const filtered = rows.filter((entry) => entry.id !== rowId);
    return filtered.length === rows.length ? null : filtered;
  });
}

export function updateCachedThreadListPendingInteractionState(
  queryClient: QueryClient,
  threadId: string,
  hasPendingInteraction: boolean,
): void {
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) => {
    let modified = false;
    const next = rows.map((row) => {
      if (row.id !== threadId) {
        return row;
      }
      modified = true;
      return { ...row, hasPendingInteraction };
    });
    return modified ? next : rows;
  });
}

function valuesShallowEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== "object" ||
    left === null ||
    Array.isArray(left) ||
    typeof right !== "object" ||
    right === null ||
    Array.isArray(right)
  ) {
    return false;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  if (leftKeys.length !== Object.keys(rightObj).length) {
    return false;
  }
  return leftKeys.every((key) => Object.is(leftObj[key], rightObj[key]));
}

function entryMatchesStatusPatch(
  row: ThreadListEntry,
  patch: ThreadStatusChangeMetadata,
): boolean {
  const fields = row as Record<string, unknown>;
  for (const [key, expected] of Object.entries(patch)) {
    if (!valuesShallowEqual(fields[key], expected)) {
      return false;
    }
  }
  return true;
}

export function updateCachedThreadListStatusStates(
  queryClient: QueryClient,
  statusChangesByThreadId: ReadonlyMap<string, ThreadStatusChangeMetadata>,
  options?: { keepNewer: boolean },
): void {
  if (statusChangesByThreadId.size === 0) {
    return;
  }
  notifyManager.batch(() => {
    applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) => {
      let draft: ThreadListEntry[] | null = null;
      for (let idx = 0; idx < rows.length; idx += 1) {
        const row = rows[idx]!;
        const patch = statusChangesByThreadId.get(row.id);
        if (!patch) {
          continue;
        }
        if (options?.keepNewer && row.updatedAt > patch.updatedAt) {
          continue;
        }
        if (entryMatchesStatusPatch(row, patch)) {
          continue;
        }
        draft ??= rows.slice();
        draft[idx] = { ...row, ...patch };
      }
      return draft ?? rows;
    });
  });
}

export function updateCachedThreadListStatusState(
  queryClient: QueryClient,
  threadId: string,
  statusChange: ThreadStatusChangeMetadata,
  options?: { keepNewer: boolean },
): void {
  updateCachedThreadListStatusStates(
    queryClient,
    new Map([[threadId, statusChange]]),
    options,
  );
}
