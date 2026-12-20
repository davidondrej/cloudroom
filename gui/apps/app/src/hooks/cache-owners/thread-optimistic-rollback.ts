import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ThreadListEntry, ThreadWithRuntime } from "@cloudroom/domain";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import {
  sidebarNavigationQueryKey,
  threadQueryKey,
  threadsQueryKey,
} from "../queries/query-keys";
import {
  applyToCachedThreadLists,
  getCachedThreadLists,
  isThreadListCacheData,
  iterateThreadListCacheEntries,
  type ThreadListCacheData,
} from "./thread-list-cache-data";

export interface FieldDelta {
  key: string;
  optimistic: unknown;
  previous: unknown;
}

export interface ThreadListFieldDelta {
  deltas: readonly FieldDelta[];
  queryKey: QueryKey;
  threadId: string;
}

export interface SidebarFieldDelta {
  deltas: readonly FieldDelta[];
  threadId: string;
}

export interface DetailFieldDelta {
  deltas: readonly FieldDelta[];
  threadId: string;
}

export interface RemovedListRowAnchor {
  entry: ThreadListEntry;
  followerIds: readonly string[];
  pageIndex: number;
  queryKey: QueryKey;
}

export type SidebarBucketTarget =
  | { kind: "mentionable-hidden" }
  | { kind: "personal" }
  | { kind: "project"; projectId: string };

export interface RemovedSidebarRowAnchor {
  bucket: SidebarBucketTarget;
  entry: ThreadListEntry;
  followerIds: readonly string[];
}

export interface PinSortKeyDelta {
  optimisticPinSortKey: string | null;
  previousPinSortKey: string | null;
  threadId: string;
}

export interface ListPinOrderDelta {
  changes: readonly PinSortKeyDelta[];
  queryKey: QueryKey;
}

export function buildFieldDeltas<T extends object>(
  before: T,
  patch: Partial<T>,
): FieldDelta[] {
  const beforeRec = before as Record<string, unknown>;
  const deltas: FieldDelta[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    deltas.push({
      key,
      optimistic: value,
      previous: beforeRec[key],
    });
  }
  return deltas;
}

export function revertMatchingFieldDeltas<T extends object>(
  current: T,
  deltas: readonly FieldDelta[],
): T {
  if (deltas.length === 0) return current;
  const rec = current as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const delta of deltas) {
    if (!Object.is(rec[delta.key], delta.optimistic)) continue;
    if (next === null) next = { ...rec };
    next[delta.key] = delta.previous;
  }
  return (next ?? current) as T;
}

export function restoreDetailFieldDelta(
  queryClient: QueryClient,
  delta: DetailFieldDelta | null,
): void {
  if (!delta || delta.deltas.length === 0) return;
  const key = threadQueryKey(delta.threadId);
  queryClient.setQueryData<ThreadWithRuntime>(key, (current) =>
    current ? revertMatchingFieldDeltas(current, delta.deltas) : current,
  );
}

export function restoreListFieldDeltas(
  queryClient: QueryClient,
  listDeltas: readonly ThreadListFieldDelta[],
): void {
  for (const item of listDeltas) {
    if (item.deltas.length === 0) continue;
    applyToCachedThreadLists(queryClient, {
      exact: true,
      mapper: (rows) => {
        let changed = false;
        const next = rows.map((row) => {
          if (row.id !== item.threadId) return row;
          const reverted = revertMatchingFieldDeltas(row, item.deltas);
          if (reverted !== row) changed = true;
          return reverted;
        });
        return changed ? next : rows;
      },
      queryKey: item.queryKey,
    });
  }
}

export function restoreSidebarFieldDelta(
  queryClient: QueryClient,
  delta: SidebarFieldDelta | null,
): void {
  if (!delta || delta.deltas.length === 0) return;
  const key = sidebarNavigationQueryKey();
  const nav = queryClient.getQueryData<SidebarBootstrapResponse>(key);
  if (!nav) return;

  const patchRows = (rows: ThreadListEntry[]): ThreadListEntry[] => {
    let changed = false;
    const next = rows.map((row) => {
      if (row.id !== delta.threadId) return row;
      const reverted = revertMatchingFieldDeltas(row, delta.deltas);
      if (reverted !== row) changed = true;
      return reverted;
    });
    return changed ? next : rows;
  };

  let anyProjectChanged = false;
  const projects = nav.projects.map((proj) => {
    const threads = patchRows(proj.threads);
    if (threads === proj.threads) return proj;
    anyProjectChanged = true;
    return { ...proj, threads };
  });
  const personalThreads = patchRows(nav.personalProject.threads);
  const hiddenThreads =
    nav.mentionableHiddenThreads === undefined
      ? undefined
      : patchRows(nav.mentionableHiddenThreads);

  if (
    !anyProjectChanged &&
    personalThreads === nav.personalProject.threads &&
    hiddenThreads === nav.mentionableHiddenThreads
  ) {
    return;
  }

  queryClient.setQueryData<SidebarBootstrapResponse>(key, {
    ...nav,
    personalProject:
      personalThreads === nav.personalProject.threads
        ? nav.personalProject
        : { ...nav.personalProject, threads: personalThreads },
    projects: anyProjectChanged ? projects : nav.projects,
    ...(hiddenThreads !== undefined
      ? { mentionableHiddenThreads: hiddenThreads }
      : {}),
  });
}

function insertAtFollowerAnchor(
  rows: ThreadListEntry[],
  entry: ThreadListEntry,
  followerIds: readonly string[],
): ThreadListEntry[] {
  if (rows.some((row) => row.id === entry.id)) return rows;
  const followerSet = new Set(followerIds);
  const insertIdx = rows.findIndex((row) => followerSet.has(row.id));
  const at = insertIdx === -1 ? rows.length : insertIdx;
  return [...rows.slice(0, at), entry, ...rows.slice(at)];
}

export function captureRemovedListAnchors(
  queryClient: QueryClient,
  targetIds: ReadonlySet<string>,
  options?: { liveOnly?: boolean },
): RemovedListRowAnchor[] {
  const anchors: RemovedListRowAnchor[] = [];
  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    const pages = Array.isArray(data) ? [data] : data.pages;
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const page = pages[pageIndex]!;
      for (let rowIndex = 0; rowIndex < page.length; rowIndex += 1) {
        const entry = page[rowIndex]!;
        if (!targetIds.has(entry.id)) continue;
        if (options?.liveOnly && entry.archivedAt !== null) continue;
        const followerIds = page.slice(rowIndex + 1).map((row) => row.id);
        anchors.push({ entry, followerIds, pageIndex, queryKey });
      }
    }
  }
  return anchors;
}

export function captureRemovedSidebarAnchors(
  queryClient: QueryClient,
  targetIds: ReadonlySet<string>,
  options?: { liveOnly?: boolean },
): RemovedSidebarRowAnchor[] {
  const nav = queryClient.getQueryData<SidebarBootstrapResponse>(
    sidebarNavigationQueryKey(),
  );
  if (!nav) return [];

  const anchors: RemovedSidebarRowAnchor[] = [];
  const scanBucket = (
    rows: readonly ThreadListEntry[],
    bucket: SidebarBucketTarget,
  ) => {
    for (let idx = 0; idx < rows.length; idx += 1) {
      const entry = rows[idx]!;
      if (!targetIds.has(entry.id)) continue;
      if (options?.liveOnly && entry.archivedAt !== null) continue;
      anchors.push({
        bucket,
        entry,
        followerIds: rows.slice(idx + 1).map((row) => row.id),
      });
    }
  };

  for (const proj of nav.projects) {
    scanBucket(proj.threads, { kind: "project", projectId: proj.id });
  }
  scanBucket(nav.personalProject.threads, { kind: "personal" });
  if (nav.mentionableHiddenThreads) {
    scanBucket(nav.mentionableHiddenThreads, { kind: "mentionable-hidden" });
  }
  return anchors;
}

/** Reinserts removed rows in reverse captured order so sibling relative order is preserved without touching other rows. */
export function reinsertRemovedListAnchors(
  queryClient: QueryClient,
  anchors: readonly RemovedListRowAnchor[],
): void {
  for (let idx = anchors.length - 1; idx >= 0; idx -= 1) {
    const anchor = anchors[idx]!;
    queryClient.setQueryData<ThreadListCacheData>(
      anchor.queryKey,
      (current) => {
        if (!isThreadListCacheData(current)) return current;
        for (const existing of iterateThreadListCacheEntries(current)) {
          if (existing.id === anchor.entry.id) return current;
        }
        if (Array.isArray(current)) {
          return insertAtFollowerAnchor(
            current,
            anchor.entry,
            anchor.followerIds,
          );
        }
        const targetPage = Math.min(anchor.pageIndex, current.pages.length - 1);
        if (targetPage < 0) return current;
        return {
          ...current,
          pages: current.pages.map((page, pageIdx) =>
            pageIdx === targetPage
              ? insertAtFollowerAnchor(page, anchor.entry, anchor.followerIds)
              : page,
          ),
        };
      },
    );
  }
}

export function reinsertRemovedSidebarAnchors(
  queryClient: QueryClient,
  anchors: readonly RemovedSidebarRowAnchor[],
): void {
  if (anchors.length === 0) return;
  const key = sidebarNavigationQueryKey();
  queryClient.setQueryData<SidebarBootstrapResponse>(key, (current) => {
    if (!current) return current;
    let next = current;

    for (let idx = anchors.length - 1; idx >= 0; idx -= 1) {
      const anchor = anchors[idx]!;
      const { bucket, entry, followerIds } = anchor;

      if (bucket.kind === "personal") {
        const updated = insertAtFollowerAnchor(
          next.personalProject.threads,
          entry,
          followerIds,
        );
        if (updated !== next.personalProject.threads) {
          next = {
            ...next,
            personalProject: { ...next.personalProject, threads: updated },
          };
        }
      } else if (bucket.kind === "mentionable-hidden") {
        const currentHidden = next.mentionableHiddenThreads ?? [];
        const updated = insertAtFollowerAnchor(
          currentHidden,
          entry,
          followerIds,
        );
        if (updated !== currentHidden) {
          next = { ...next, mentionableHiddenThreads: updated };
        }
      } else {
        const projIdx = next.projects.findIndex(
          (proj) => proj.id === bucket.projectId,
        );
        if (projIdx === -1) continue;
        const proj = next.projects[projIdx]!;
        const updated = insertAtFollowerAnchor(
          proj.threads,
          entry,
          followerIds,
        );
        if (updated !== proj.threads) {
          const projects = next.projects.slice();
          projects[projIdx] = { ...proj, threads: updated };
          next = { ...next, projects };
        }
      }
    }
    return next;
  });
}

export function diffPinSortKeys(
  beforeRows: readonly ThreadListEntry[],
  afterRows: readonly ThreadListEntry[],
): PinSortKeyDelta[] {
  const afterById = new Map(afterRows.map((row) => [row.id, row]));
  const changes: PinSortKeyDelta[] = [];
  for (const prev of beforeRows) {
    const next = afterById.get(prev.id);
    if (!next || Object.is(prev.pinSortKey, next.pinSortKey)) continue;
    changes.push({
      optimisticPinSortKey: next.pinSortKey,
      previousPinSortKey: prev.pinSortKey,
      threadId: prev.id,
    });
  }
  return changes;
}

export function revertPinSortKeysInRows(
  rows: ThreadListEntry[],
  changes: readonly PinSortKeyDelta[],
): ThreadListEntry[] {
  if (changes.length === 0) return rows;
  const byId = new Map(changes.map((item) => [item.threadId, item]));
  let changed = false;
  const next = rows.map((row) => {
    const delta = byId.get(row.id);
    if (!delta || !Object.is(row.pinSortKey, delta.optimisticPinSortKey)) {
      return row;
    }
    changed = true;
    return { ...row, pinSortKey: delta.previousPinSortKey };
  });
  return changed ? next : rows;
}
