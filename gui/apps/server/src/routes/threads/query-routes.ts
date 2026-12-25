import {
  countClaimedQueuedThreadMessages,
  countNonDeletedAssignedChildThreads,
  countThreads,
  getThread,
  hydrateThreadSearchFromExternalMatches,
  listLatestEventTimesByThreadIds,
  listThreadMentionRowsByIds,
  listThreadsWithPendingInteractionState,
  searchThreadsInBackground,
} from "@cloudroom/db";
import { DIRECTOR_PLUGIN_ID } from "@cloudroom/domain";
import {
  publicApiRoutes,
  THREAD_COUNT_ANY_PARENT,
  THREAD_COUNT_ROOT_PARENT,
  typedRoutes,
  type PublicApiSchema,
  type ResolveThreadMentionsResponse,
  type ThreadChildSummaryResponse,
  type ThreadCountResponse,
  type ThreadRequestLookupResponse,
  type ThreadRunningResponse,
  type ThreadSearchResponse,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import {
  getCallerMachineHostId,
  threadBelongsToHost,
} from "../../machine-access-guard.js";
import {
  requirePublicProject,
  requirePublicThread,
} from "../../services/lib/entity-lookup.js";
import { parsePaginationQuery } from "../../services/lib/validation.js";
import { listRunningThreadsWithIntendedHosts } from "../../services/threads/dispatch-attempt.js";
import { listThreadWithDescendants } from "../../services/threads/thread-archive.js";
import { findThreadByRequestId } from "../../services/threads/thread-create.js";
import { toThreadResponseFromThread } from "../../services/threads/thread-runtime-display.js";
import type { AppDeps } from "../../types.js";
import {
  assertThreadSectionExists,
  enrichThreadListEntries,
  formatThreadSearchResponse,
  hydrateThreadWithIncludes,
  loadSearchCandidateThreadIds,
  nonWhitespaceLength,
  parseRequestedThreadIncludes,
  parseValidatedSearchGroupLimit,
  resolveMentionDisplayLabel,
} from "./query-helpers.js";

function toParentCountFilter(parentThreadId: string | undefined) {
  if (parentThreadId === undefined) return undefined;
  if (parentThreadId === THREAD_COUNT_ROOT_PARENT) {
    return { kind: "root" as const };
  }
  if (parentThreadId === THREAD_COUNT_ANY_PARENT) {
    return { kind: "child" as const };
  }
  return { kind: "id" as const, parentThreadId };
}

function machineVisibilityFilter(machineHostId: string | null) {
  return machineHostId === null
    ? {}
    : {
        excludeCloud: true,
        excludeOriginPluginId: DIRECTOR_PLUGIN_ID,
        hostId: machineHostId,
      };
}

export function registerThreadQueryRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.threads;

  router.get(endpoints.count, (context, query) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    if (
      machineHostId !== null &&
      query.hostId !== undefined &&
      query.hostId !== machineHostId
    ) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only count threads on their own host",
      );
    }
    if (query.projectId) {
      requirePublicProject(deps.db, query.projectId);
    }

    const parent = toParentCountFilter(query.parentThreadId);
    const effectiveHostId = machineHostId ?? query.hostId;
    const counted = countThreads(deps.db, {
      archivedOnly: query.archivedOnly === "true",
      includeArchived: query.includeArchived === "true",
      includeHidden: query.includeHidden === "true",
      includeMentionableHidden: query.includeMentionableHidden === "true",
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(effectiveHostId !== undefined ? { hostId: effectiveHostId } : {}),
      ...(machineHostId !== null
        ? { excludeCloud: true, excludeOriginPluginId: DIRECTOR_PLUGIN_ID }
        : {}),
      ...(query.providerId !== undefined
        ? { providerId: query.providerId }
        : {}),
      ...(query.projectId !== undefined ? { projectId: query.projectId } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(query.groupBy !== undefined ? { groupBy: query.groupBy } : {}),
    });

    const response: ThreadCountResponse = {
      total: counted.total,
      ...(counted.groups !== undefined ? { groups: counted.groups } : {}),
    };
    return context.json(response);
  });

  router.get(endpoints.running, (context) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    const active = listRunningThreadsWithIntendedHosts(deps);
    if (machineHostId === null) {
      return context.json(active satisfies ThreadRunningResponse);
    }
    const visible = active.filter((item) => {
      if (item.hostId !== machineHostId) return false;
      const row = getThread(deps.db, item.id);
      return (
        row !== null &&
        row.executionTarget !== "cloud" &&
        row.originPluginId !== DIRECTOR_PLUGIN_ID
      );
    });
    return context.json(visible satisfies ThreadRunningResponse);
  });

  router.get(endpoints.byRequestId, (context, query) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    requirePublicProject(deps.db, query.projectId);
    const found = findThreadByRequestId(deps, query.projectId, query.requestId);
    const hiddenFromCaller =
      machineHostId !== null &&
      found.thread !== null &&
      !threadBelongsToHost(deps.db, found.thread, machineHostId);
    if (hiddenFromCaller) {
      return context.json({
        state: "none",
        thread: null,
        threadId: null,
      } satisfies ThreadRequestLookupResponse);
    }

    return context.json({
      state: found.state,
      thread:
        found.thread && found.thread.deletedAt === null
          ? toThreadResponseFromThread(deps, { thread: found.thread })
          : null,
      threadId: found.thread?.id ?? null,
    } satisfies ThreadRequestLookupResponse);
  });

  router.get(endpoints.list, (context, query) => {
    const paging = parsePaginationQuery({
      limit: query.limit,
      offset: query.offset,
    });
    if (query.projectId) {
      requirePublicProject(deps.db, query.projectId);
    }
    if (query.sectionId && query.unsectioned === "true") {
      throw new ApiError(
        400,
        "invalid_request",
        "sectionId and unsectioned cannot be used together",
      );
    }
    if (query.sectionId) {
      assertThreadSectionExists(deps, query.sectionId);
    }
    if (query.beforeId && query.sort !== "id") {
      throw new ApiError(400, "invalid_request", "beforeId needs sort=id");
    }

    const machineHostId = getCallerMachineHostId(deps, context);
    const rows = listThreadsWithPendingInteractionState(deps.db, {
      archived:
        query.archived === undefined ? undefined : query.archived === "true",
      hasParent:
        query.hasParent === undefined ? undefined : query.hasParent === "true",
      includeHidden: query.includeHidden === "true",
      includeMentionableHidden: query.includeMentionableHidden === "true",
      ...machineVisibilityFilter(machineHostId),
      ...(query.status ? { status: query.status } : {}),
      ...(query.providerId ? { providerId: query.providerId } : {}),
      ...(query.executionTarget
        ? { executionTarget: query.executionTarget }
        : {}),
      ...(query.pinned ? { pinned: query.pinned === "true" } : {}),
      ...(query.sort ? { sort: query.sort } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.environmentId ? { environmentId: query.environmentId } : {}),
      ...(query.parentThreadId ? { parentThreadId: query.parentThreadId } : {}),
      ...(query.sourceThreadId ? { sourceThreadId: query.sourceThreadId } : {}),
      ...(query.sectionId ? { sectionId: query.sectionId } : {}),
      ...(query.unsectioned === "true" ? { unsectioned: true } : {}),
      ...(query.originKind ? { originKind: query.originKind } : {}),
      ...(query.originPluginId ? { originPluginId: query.originPluginId } : {}),
      ...(paging.limit !== undefined ? { limit: paging.limit } : {}),
      ...(paging.offset !== undefined ? { offset: paging.offset } : {}),
      ...(query.beforeId ? { beforeId: query.beforeId } : {}),
    });

    return context.json(enrichThreadListEntries(deps, rows));
  });

  router.get(endpoints.search, async (context, query) => {
    const trimmed = query.query.trim();
    if (nonWhitespaceLength(trimmed) < 2) {
      throw new ApiError(
        400,
        "invalid_request",
        "query must contain at least two non-whitespace characters",
      );
    }
    const limitPerGroup = parseValidatedSearchGroupLimit(query.limitPerGroup);
    if (query.projectId) {
      requirePublicProject(deps.db, query.projectId);
    }

    const machineHostId = getCallerMachineHostId(deps, context);
    const scope = {
      ...machineVisibilityFilter(machineHostId),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.hasParent ? { hasParent: query.hasParent === "true" } : {}),
    };

    const indexed = deps.searchIndex
      ? await deps.searchIndex.search(trimmed, {
          filterThreadIds: loadSearchCandidateThreadIds(deps, {
            hasParent: query.hasParent,
            machineHostId,
            projectId: query.projectId,
          }),
          limitPerGroup,
        })
      : null;

    const rawResults =
      indexed !== null
        ? hydrateThreadSearchFromExternalMatches(deps.db, {
            limitPerGroup,
            query: trimmed,
            rows: indexed,
            ...scope,
          })
        : await searchThreadsInBackground(
            deps.db,
            { limitPerGroup, query: trimmed, ...scope },
            context.req.raw.signal,
          );

    return context.json(
      formatThreadSearchResponse(
        deps,
        rawResults,
      ) satisfies ThreadSearchResponse,
    );
  });

  router.post(endpoints.resolveMentions, (context, payload) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    const allowedIds = [...new Set(payload.threadIds)].filter((id) => {
      if (machineHostId === null) return true;
      const row = getThread(deps.db, id);
      return row !== null && threadBelongsToHost(deps.db, row, machineHostId);
    });

    const byId = new Map(
      listThreadMentionRowsByIds(deps.db, allowedIds).map((row) => [
        row.id,
        row,
      ]),
    );
    const mentions: ResolveThreadMentionsResponse = [];
    for (const id of allowedIds) {
      const row = byId.get(id);
      if (row) {
        mentions.push({
          label: resolveMentionDisplayLabel(row),
          projectId: row.projectId,
          threadId: row.id,
        });
      }
    }
    return context.json(mentions);
  });

  router.get(endpoints.get, (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const hydrated = hydrateThreadWithIncludes(
      deps,
      thread,
      parseRequestedThreadIncludes(query),
    );
    const lastActivityAt =
      thread.executionTarget === "cloud"
        ? null
        : (thread.lastActivityAt ??
          listLatestEventTimesByThreadIds(deps.db, [thread.id]).get(
            thread.id,
          ) ??
          null);

    return context.json({
      ...hydrated,
      dispatchingMessageCount: countClaimedQueuedThreadMessages(
        deps.db,
        thread.id,
      ),
      lastActivityAt,
    });
  });

  router.get(endpoints.childSummary, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const nonDeletedChildCount = countNonDeletedAssignedChildThreads(deps.db, {
      parentThreadId: thread.id,
    });
    const runningThreadCount = listThreadWithDescendants(deps, thread).filter(
      (candidate) =>
        candidate.archivedAt === null &&
        (candidate.status === "starting" || candidate.status === "active"),
    ).length;

    return context.json({
      nonDeletedChildCount,
      runningThreadCount,
    } satisfies ThreadChildSummaryResponse);
  });
}
