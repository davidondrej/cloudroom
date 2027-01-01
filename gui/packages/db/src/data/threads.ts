import { eq, isNotNull, isNull } from "drizzle-orm";
import type {
  JsonObject,
  McpScope,
  ServiceTier,
  ThreadChangeKind,
  ThreadOriginKind,
  ThreadPurpose,
  ThreadStatus,
  ThreadVisibility,
} from "@cloudroom/domain";
import type { DbQueryConnection } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createThreadId } from "../ids.js";
import { environments, threads } from "../schema.js";
import { getMcpScope, setMcpScope } from "./app-settings.js";
import { executeNeighborReorder } from "./neighbor-reorder.js";
import { createOrderKeyBetween } from "./order-keys.js";
import {
  allOf,
  findOneRow,
  insertOneRow,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";
import { unhideProjectForVisibleThread } from "./thread-lifecycle.js";
import { insertThreadPluginMetadata } from "./thread-plugin-metadata.js";
import {
  getFirstPinnedThread,
  listActiveVisiblePinnedThreadRoots,
  liveThreads,
  nonDeletedThreads,
  pinnedThreadWhere,
  type ThreadDb,
  type ThreadRow,
} from "./thread-queries.js";
import {
  notifyThreadSearchObservers,
  upsertThreadTitleSearchSegments,
} from "./thread-search.js";

export {
  countLiveThreadsInEnvironment,
  countNonDeletedAssignedChildThreads,
  countThreads,
  getThread,
  getThreadExecutionOverride,
  getThreadSpeed,
  getThreadStartupContext,
  listActiveHostThreads,
  listActiveVisiblePinnedThreadRoots,
  listActiveVisiblePinnedThreadRootsWithPendingInteractionState,
  listHiddenSourceThreads,
  listHostThreadIds,
  listLiveThreadsInEnvironment,
  listNonDeletedChildThreads,
  listRunningThreads,
  listThreadEnvironmentAssignmentsOnHost,
  listThreadMentionRowsByIds,
  listThreadsWithPendingInteractionState,
  listThreadsWithPendingInteractionStateForProjects,
  listUnarchivedAssignedChildThreads,
  listUnarchivedHiddenSourceThreads,
  setThreadExecutionOverride,
  setThreadStartupContext,
} from "./thread-queries.js";
export type {
  CountLiveThreadsInEnvironmentArgs,
  CountNonDeletedAssignedChildThreadsArgs,
  CountThreadsGroupBy,
  CountThreadsOptions,
  CountThreadsResult,
  ListActiveHostThreadsArgs,
  ListHostThreadIdsArgs,
  ListLiveThreadsInEnvironmentArgs,
  ListNonDeletedChildThreadsArgs,
  ListThreadEnvironmentAssignmentsOnHostArgs,
  ListThreadsForProjectsOptions,
  ListThreadsOptions,
  ListUnarchivedAssignedChildThreadsArgs,
  ListUnarchivedHiddenSourceThreadsArgs,
  RunningThreadRow,
  SetThreadExecutionOverrideInput,
  SetThreadStartupContextInput,
  ThreadCountGroupRow,
  ThreadEnvironmentAssignmentRow,
  ThreadExecutionOverride,
  ThreadMentionRow,
  ThreadWithPendingInteractionState,
} from "./thread-queries.js";
export {
  THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT,
  THREAD_SEARCH_LIMIT_PER_GROUP_MAX,
  deleteThreadSearchSegment,
  hydrateThreadSearchFromExternalMatches,
  registerThreadSearchObserver,
  searchThreadsInBackground,
  searchThreadsWithPendingInteractionState,
  upsertThreadSearchSegments,
} from "./thread-search.js";
export type {
  HydrateExternalThreadSearchArgs,
  SearchThreadsWithPendingInteractionStateArgs,
  ThreadSearchHighlightRange,
  ThreadSearchMatch,
  ThreadSearchObserver,
  ThreadSearchResult,
  ThreadSearchResultGroup,
  ThreadSearchResults,
  UpsertThreadSearchSegmentInput,
  UpsertThreadSearchSegmentsArgs,
  UpsertThreadTitleSearchSegmentsArgs,
} from "./thread-search.js";
export {
  ThreadLifecycleEventNotAppliedError,
  applyThreadLifecycleEvent,
  applyThreadLifecycleEventInTransaction,
  archiveThread,
  deleteThread,
  hasActiveThreadAttention,
  markThreadDeleted,
  markThreadStorageDeleted,
  requireThreadLifecycleEventApplied,
  statusTransitionNeedsAttention,
  unarchiveThread,
} from "./thread-lifecycle.js";
export type {
  ApplyThreadLifecycleEventArgs,
  ApplyThreadLifecycleEventNoopReason,
  ApplyThreadLifecycleEventOutcome,
  MarkThreadDeletedArgs,
} from "./thread-lifecycle.js";

export interface CreateThreadInput {
  id?: string;
  executionTarget?: "local" | "cloud";
  projectId: string;
  environmentId?: string | null;
  providerId: string;
  title?: string | null;
  titleFallback?: string | null;
  pinned?: boolean;
  sectionId?: string | null;
  status?: ThreadStatus;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originKind?: ThreadOriginKind | null;
  originPluginId?: string | null;
  pluginMetadata?: { pluginId: string; metadata: JsonObject } | null;
  visibility?: ThreadVisibility;
  serviceTierOverride?: ServiceTier;
  mcpConfig?: McpScope | null;
  createdAt?: number;
  latestAttentionAt?: number;
}

export interface PinThreadArgs {
  pinnedAt?: number;
  threadId: string;
}

export interface UnpinThreadArgs {
  threadId: string;
}

export interface ReorderPinnedThreadArgs {
  db: ThreadDb;
  nextThreadId: string | null;
  notifier: DbNotifier;
  previousThreadId: string | null;
  threadId: string;
}

export interface ReorderPinnedThreadSuccess {
  kind: "reordered";
  threads: ThreadRow[];
}

export interface ReorderPinnedThreadUnchanged {
  kind: "unchanged";
  threads: ThreadRow[];
}

export interface ReorderPinnedThreadNotFound {
  kind: "not_found";
}

export interface ReorderPinnedThreadNotPinned {
  kind: "not_pinned";
}

export interface ReorderPinnedThreadStaleNeighbor {
  kind: "stale_neighbor";
}

export interface ReorderPinnedThreadInvalidNeighborOrder {
  kind: "invalid_neighbor_order";
}

export interface ReorderPinnedThreadGroupedPin {
  kind: "grouped_pin";
  threadId: string;
  parentThreadId: string;
  rootThreadId: string;
}

export type ReorderPinnedThreadResult =
  | ReorderPinnedThreadSuccess
  | ReorderPinnedThreadUnchanged
  | ReorderPinnedThreadNotFound
  | ReorderPinnedThreadNotPinned
  | ReorderPinnedThreadStaleNeighbor
  | ReorderPinnedThreadInvalidNeighborOrder
  | ReorderPinnedThreadGroupedPin;

export interface UpdateThreadInput {
  environmentId?: string | null;
  projectId?: string;
  sectionId?: string | null;
  lastReadAt?: number | null;
  parentThreadId?: string | null;
  providerId?: string;
  title?: string | null;
  visibility?: ThreadVisibility;
}

function setThreadPinState(
  db: ThreadDb,
  notifier: DbNotifier,
  threadId: string,
  target: { pinned: true; pinnedAt?: number } | { pinned: false },
): ThreadRow | null {
  const result = db.transaction(
    (tx): { changed: boolean; thread: ThreadRow } | null => {
      const existing = findOneRow(tx, threads, eq(threads.id, threadId));
      if (!existing || existing.deletedAt !== null) {
        return null;
      }

      const alreadyPinned =
        existing.pinnedAt !== null && existing.pinSortKey !== null;
      const alreadyUnpinned =
        existing.pinnedAt === null && existing.pinSortKey === null;
      if (target.pinned ? alreadyPinned : alreadyUnpinned) {
        return { changed: false, thread: existing };
      }

      const now = Date.now();
      const patch = target.pinned
        ? {
            pinnedAt: target.pinnedAt ?? now,
            pinSortKey: createOrderKeyBetween({
              previousKey: null,
              nextKey: getFirstPinnedThread(tx)?.pinSortKey ?? null,
            }),
            updatedAt: now,
          }
        : { pinnedAt: null, pinSortKey: null, updatedAt: now };

      const updated = updateOneRow(
        tx,
        threads,
        nonDeletedThreads(eq(threads.id, threadId)),
        patch,
      );
      return updated ? { changed: true, thread: updated } : null;
    },
    { behavior: "immediate" },
  );

  if (result?.changed) {
    notifier.notifyThread(threadId, ["pin-state-changed"], {
      projectId: result.thread.projectId,
    });
  }
  return result?.thread ?? null;
}

function detectGroupedPinConflict(
  tx: ThreadDb,
  candidateIds: readonly (string | null)[],
  rootIds: ReadonlySet<string>,
): ReorderPinnedThreadGroupedPin | null {
  const loadPinned = (id: string) =>
    findOneRow(tx, threads, liveThreads(pinnedThreadWhere(), eq(threads.id, id)));

  for (const id of candidateIds) {
    if (id === null || rootIds.has(id)) {
      continue;
    }
    const row = loadPinned(id);
    if (!row || row.parentThreadId === null) {
      continue;
    }

    let ancestor = row.parentThreadId;
    const seen = new Set<string>();
    while (!rootIds.has(ancestor) && !seen.has(ancestor)) {
      seen.add(ancestor);
      const next = loadPinned(ancestor)?.parentThreadId;
      if (!next) {
        break;
      }
      ancestor = next;
    }

    if (rootIds.has(ancestor)) {
      return {
        kind: "grouped_pin",
        threadId: row.id,
        parentThreadId: row.parentThreadId,
        rootThreadId: ancestor,
      };
    }
  }
  return null;
}

export function createThread(
  db: DbQueryConnection,
  notifier: DbNotifier,
  input: CreateThreadInput,
): ThreadRow {
  const now = Date.now();
  const id = input.id ?? createThreadId();
  const originKind = input.originKind ?? null;

  const { created, clearedRetirement } = db.transaction(
    (tx) => {
      const pinSortKey = input.pinned
        ? createOrderKeyBetween({
            previousKey: null,
            nextKey: getFirstPinnedThread(tx)?.pinSortKey ?? null,
          })
        : null;

      const row = insertOneRow(tx, threads, {
        id,
        executionTarget: input.executionTarget ?? "local",
        projectId: input.projectId,
        environmentId: input.environmentId ?? null,
        providerId: input.providerId,
        title: input.title ?? null,
        titleFallback: input.titleFallback ?? null,
        pinnedAt: input.pinned ? now : null,
        pinSortKey,
        sectionId: input.sectionId ?? null,
        status: input.status ?? "starting",
        parentThreadId:
          originKind === null ? (input.parentThreadId ?? null) : null,
        sourceThreadId:
          input.sourceThreadId ??
          (originKind === null ? null : (input.parentThreadId ?? null)),
        originKind,
        originPluginId: input.originPluginId ?? null,
        visibility: input.visibility ?? "visible",
        serviceTierOverride: input.serviceTierOverride,
        lastReadAt: now,
        latestAttentionAt: input.latestAttentionAt ?? now,
        createdAt: input.createdAt ?? now,
        updatedAt: now,
      });

      upsertThreadTitleSearchSegments(tx, {
        threadId: row.id,
        title: row.title,
        titleFallback: row.titleFallback,
        updatedAt: now,
      });

      // A fork keeps its source's MCP servers.
      const mcpConfig =
        input.mcpConfig ??
        (row.sourceThreadId ? getMcpScope(tx, row.sourceThreadId) : null);
      if (mcpConfig) setMcpScope(tx, id, mcpConfig);

      if (
        input.pluginMetadata &&
        Object.keys(input.pluginMetadata.metadata).length > 0
      ) {
        insertThreadPluginMetadata(tx, {
          threadId: row.id,
          pluginId: input.pluginMetadata.pluginId,
          metadata: input.pluginMetadata.metadata,
        });
      }

      const cleared =
        row.environmentId !== null &&
        updateManyRows(
          tx,
          environments,
          allOf(
            eq(environments.id, row.environmentId),
            isNull(environments.teardownStatus),
            isNotNull(environments.retireAt),
          ),
          { retireAt: null, updatedAt: now },
        ) > 0;

      return { created: row, clearedRetirement: cleared };
    },
    { behavior: "immediate" },
  );

  if (clearedRetirement && created.environmentId !== null) {
    notifier.notifyEnvironment(created.environmentId, ["metadata-changed"]);
  }
  notifier.notifyThread(id, ["thread-created"], { projectId: input.projectId });
  notifier.notifyProject(input.projectId, ["threads-changed"]);
  if (created.originPluginId === null && created.parentThreadId === null) {
    unhideProjectForVisibleThread(db, notifier, created);
  }
  return created;
}

export function pinThread(
  db: ThreadDb,
  notifier: DbNotifier,
  args: PinThreadArgs,
): ThreadRow | null {
  return setThreadPinState(db, notifier, args.threadId, {
    pinned: true,
    pinnedAt: args.pinnedAt,
  });
}

export function unpinThread(
  db: ThreadDb,
  notifier: DbNotifier,
  args: UnpinThreadArgs,
): ThreadRow | null {
  return setThreadPinState(db, notifier, args.threadId, { pinned: false });
}

export function reorderPinnedThread({
  db,
  nextThreadId,
  notifier,
  previousThreadId,
  threadId,
}: ReorderPinnedThreadArgs): ReorderPinnedThreadResult {
  const outcome = db.transaction(
    (tx): ReorderPinnedThreadResult => {
      const subject = findOneRow(tx, threads, eq(threads.id, threadId));
      if (!subject || subject.deletedAt !== null) {
        return { kind: "not_found" };
      }
      if (subject.pinnedAt === null || subject.pinSortKey === null) {
        return { kind: "not_pinned" };
      }

      const initialRoots = listActiveVisiblePinnedThreadRoots(tx);
      const rootIds = new Set(initialRoots.map((r) => r.id));

      const grouped = detectGroupedPinConflict(
        tx,
        [threadId, previousThreadId, nextThreadId],
        rootIds,
      );
      if (grouped) {
        return grouped;
      }
      if (!rootIds.has(threadId)) {
        return { kind: "stale_neighbor" };
      }

      const rootsById = new Map(initialRoots.map((r) => [r.id, r]));
      let dirty = false;
      const result = executeNeighborReorder({
        movedId: threadId,
        previousId: previousThreadId,
        nextId: nextThreadId,
        resolveNeighbor: (id) => rootsById.get(id) ?? null,
        getSortKey: (r) => r.pinSortKey,
        listItems: () =>
          dirty ? listActiveVisiblePinnedThreadRoots(tx) : initialRoots,
        applySortKey: (pinSortKey) => {
          const changed =
            updateManyRows(
              tx,
              threads,
              allOf(eq(threads.id, threadId), pinnedThreadWhere()),
              { pinSortKey, updatedAt: Date.now() },
            ) > 0;
          if (changed) {
            dirty = true;
          }
          return changed;
        },
      });

      if (result.kind === "reordered" || result.kind === "unchanged") {
        return { kind: result.kind, threads: result.items };
      }
      return result;
    },
    { behavior: "immediate" },
  );

  if (outcome.kind === "reordered") {
    const moved = outcome.threads.find((r) => r.id === threadId);
    if (moved) {
      notifier.notifyThread(threadId, ["pin-state-changed"], {
        projectId: moved.projectId,
      });
    }
  }
  return outcome;
}

export function updateThread(
  db: ThreadDb,
  notifier: DbNotifier,
  id: string,
  input: UpdateThreadInput,
): ThreadRow | null {
  const now = Date.now();
  const existing = findOneRow(db, threads, eq(threads.id, id));
  if (!existing) {
    return null;
  }

  const eventsToEmit = new Set<ThreadChangeKind>();
  const patch: Partial<typeof threads.$inferInsert> = { updatedAt: now };

  if ("title" in input) {
    patch.title = input.title;
    eventsToEmit.add("title-changed");
  }
  if ("sectionId" in input) {
    patch.sectionId = input.sectionId;
    eventsToEmit.add("title-changed");
  }
  if ("lastReadAt" in input) {
    patch.lastReadAt = input.lastReadAt;
    eventsToEmit.add("read-state-changed");
  }
  if ("visibility" in input) {
    patch.visibility = input.visibility;
    if (input.visibility !== existing.visibility) {
      eventsToEmit.add("title-changed");
    }
  }
  if ("parentThreadId" in input) {
    patch.parentThreadId = input.parentThreadId;
    if (input.parentThreadId !== existing.parentThreadId) {
      eventsToEmit.add("parent-changed");
    }
  }
  if ("environmentId" in input) {
    patch.environmentId = input.environmentId;
    if (input.environmentId !== existing.environmentId) {
      eventsToEmit.add("environment-changed");
    }
  }
  if ("providerId" in input && input.providerId !== existing.providerId) {
    eventsToEmit.add("execution-options-changed");
    eventsToEmit.add("title-changed");
  }
  if (input.providerId !== undefined) {
    patch.providerId = input.providerId;
  }

  const changedProject =
    input.projectId !== undefined && input.projectId !== existing.projectId;
  if (changedProject) {
    patch.projectId = input.projectId;
    eventsToEmit.add("title-changed");
    eventsToEmit.add("environment-changed");
  }

  const next = updateOneRow(db, threads, eq(threads.id, id), patch);
  if (!next) {
    return null;
  }

  if ("title" in input) {
    upsertThreadTitleSearchSegments(db, {
      threadId: next.id,
      title: next.title,
      titleFallback: next.titleFallback,
      updatedAt: now,
    });
  }

  if (eventsToEmit.size > 0) {
    notifier.notifyThread(
      id,
      [...eventsToEmit],
      changedProject ? {} : { projectId: existing.projectId },
    );
  }
  return next;
}

export function setThreadPurpose(
  db: ThreadDb,
  notifier: DbNotifier,
  id: string,
  purpose: ThreadPurpose,
): boolean {
  const updated = updateOneRow(db, threads, eq(threads.id, id), { purpose });
  if (!updated) {
    return false;
  }

  if (purpose?.text) {
    const seg = {
      sourceKey: "purpose",
      sourceKind: "system_message" as const,
      sourceSeq: null,
      text: purpose.text,
      threadId: id,
      updatedAt: purpose.updatedAt,
    };
    notifyThreadSearchObservers(db, (obs) => obs.onUpsert([seg]));
  }

  notifier.notifyThread(id, ["purpose-changed"], {
    projectId: updated.projectId,
  });
  return true;
}
