import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import {
  THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT,
  THREAD_SEARCH_LIMIT_PER_GROUP_MAX,
  countClaimedQueuedThreadMessages,
  countNonDeletedAssignedChildThreads,
  countThreads,
  createEventId,
  environments as environmentsTable,
  getEnvironment,
  getThread,
  getThreadSectionById,
  hydrateThreadSearchFromExternalMatches,
  listLatestEventTimesByThreadIds,
  listThreadMentionRowsByIds,
  listThreadsWithPendingInteractionState,
  searchThreadsWithPendingInteractionState,
  threads as threadsTable,
  updateThread,
  type ThreadSearchResultGroup as DbThreadSearchResultGroup,
  type UpdateThreadInput,
} from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  isMentionableHiddenThread,
  THREAD_MODEL_SELECTION_OPERATION,
  threadScope,
  type AgentSwitch,
  type Environment,
  type Thread,
  type ThreadListEntry,
} from "@cloudroom/domain";
import { toEnvironmentResponse } from "../../services/environments/environment-response.js";
import {
  threadIncludeOptionSchema,
  THREAD_COUNT_ANY_PARENT,
  THREAD_COUNT_ROOT_PARENT,
  publicApiRoutes,
  typedRoutes,
  type ThreadGetQuery,
  type ThreadIncludeOption,
  type ThreadChildSummaryResponse,
  type ThreadCountResponse,
  type ThreadRequestLookupResponse,
  type ThreadRunningResponse,
  type ThreadSearchResponse,
  type ThreadWithIncludesResponse,
  type PublicApiSchema,
  type ResolveThreadMentionsResponse,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  parseInteger,
  parsePaginationQuery,
} from "../../services/lib/validation.js";
import {
  getNonDestroyedHostWithStatus,
  requireEnvironment,
  requirePublicProject,
  requirePublicThread,
} from "../../services/lib/entity-lookup.js";
import { listRunningThreadsWithIntendedHosts } from "../../services/threads/dispatch-attempt.js";
import { dispatchThreadRenameCommand } from "../../services/threads/thread-commands.js";
import { deleteThreadOnMac } from "../../services/threads/thread-lifecycle.js";
import { listThreadWithDescendants } from "../../services/threads/thread-archive.js";
import {
  createThreadOnce,
  findThreadByRequestId,
} from "../../services/threads/thread-create.js";
import { cancelThreadTitleRetry } from "../../services/threads/thread-metadata-inference.js";
import { cancelTitleRecheck } from "../../services/threads/title-recheck.js";
import { createThreadForkFromRequest } from "../../services/threads/thread-fork.js";
import { requireChildThreadsConfirmation } from "../../services/threads/child-thread-confirmation.js";
import {
  toThreadListEntryResponses,
  toThreadResponseFromThread,
} from "../../services/threads/thread-runtime-display.js";
import { assertValidParentThread } from "../../services/threads/thread-parent.js";
import { handleThreadOwnershipChange } from "../../services/threads/thread-ownership.js";
import { appendThreadEvent } from "../../services/threads/thread-events.js";
import { applyThreadExecutionOverride } from "../../services/threads/thread-execution-override.js";
import { tryResolveExistingThreadExecutionPlan } from "../../services/threads/thread-execution-plan.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { noteRoomCliStart } from "../../services/system/agent-starts.js";
import { normalizeCloudProvider } from "../../services/cloudroom/events.js";
import { binding, cloudExecutions } from "../../services/cloudroom/store.js";
import { asleepSince } from "../../services/cloudroom/cloud-sync.js";
import {
  requireSwitchableThread,
  switchThreadHarness,
  type HarnessSwitchResend,
} from "../../services/threads/thread-harness-switch.js";
import {
  assertMachineThreadAllowed,
  assertMachineThreadCreateAllowed,
  assertMachineThreadForkAllowed,
  getCallerMachineHostId,
  threadBelongsToHost,
} from "../../machine-access-guard.js";

function parseThreadIncludes(query: ThreadGetQuery): Set<ThreadIncludeOption> {
  const includes = new Set<ThreadIncludeOption>();
  if (!query.include) {
    return includes;
  }
  for (const value of query.include.split(",")) {
    includes.add(threadIncludeOptionSchema.parse(value));
  }
  return includes;
}

interface BuildThreadResponseArgs {
  includes: Set<ThreadIncludeOption>;
  thread: Thread;
}

type ThreadSearchResultGroupResponse = ThreadSearchResponse["active"];

interface BuildThreadSearchGroupResponseArgs {
  group: DbThreadSearchResultGroup;
}

interface BuildThreadSearchResponseArgs {
  active: DbThreadSearchResultGroup;
  archived: DbThreadSearchResultGroup;
}

function resolveIncludedThreadEnvironment(
  deps: Pick<AppDeps, "db">,
  thread: Thread,
): Environment | null {
  if (thread.environmentId === null) {
    return null;
  }
  const environment = getEnvironment(deps.db, thread.environmentId);
  return environment === null ? null : toEnvironmentResponse(environment);
}

function buildThreadResponse(
  deps: AppDeps,
  args: BuildThreadResponseArgs,
): ThreadWithIncludesResponse {
  const response: ThreadWithIncludesResponse = toThreadResponseFromThread(
    deps,
    {
      thread: args.thread,
    },
  );
  const shouldResolveEnvironment =
    args.includes.has("environment") || args.includes.has("host");
  const environment = shouldResolveEnvironment
    ? resolveIncludedThreadEnvironment(deps, args.thread)
    : null;

  if (args.includes.has("environment")) {
    response.environment = environment;
  }
  if (args.includes.has("host")) {
    response.host = environment
      ? getNonDestroyedHostWithStatus(deps, environment.hostId)
      : null;
  }
  return response;
}

function countNonWhitespaceChars(value: string): number {
  return value.replaceAll(/\s/gu, "").length;
}

function threadMentionLabel(thread: {
  id: string;
  title: string | null;
  titleFallback: string | null;
}): string {
  if (thread.title && thread.title.trim().length > 0) {
    return thread.title;
  }
  if (thread.titleFallback && thread.titleFallback.trim().length > 0) {
    return thread.titleFallback;
  }
  return `Thread ${thread.id.slice(0, 8)}`;
}

function parseSearchLimitPerGroup(value: string | undefined): number {
  const limit =
    value === undefined
      ? THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT
      : parseInteger(value, "limitPerGroup");
  if (limit <= 0) {
    throw new ApiError(
      400,
      "invalid_request",
      "limitPerGroup must be positive",
    );
  }
  if (limit > THREAD_SEARCH_LIMIT_PER_GROUP_MAX) {
    throw new ApiError(
      400,
      "invalid_request",
      `limitPerGroup must be at most ${THREAD_SEARCH_LIMIT_PER_GROUP_MAX}`,
    );
  }
  return limit;
}

function requireThreadSection(
  deps: Pick<AppDeps, "db">,
  sectionId: string,
): void {
  if (!getThreadSectionById(deps.db, sectionId)) {
    throw new ApiError(404, "section_not_found", "Section not found");
  }
}

function buildThreadSearchGroupResponse(
  deps: AppDeps,
  args: BuildThreadSearchGroupResponseArgs,
): ThreadSearchResultGroupResponse {
  const threadEntries = toThreadListEntryResponses(deps, {
    threads: args.group.results.map((result) => result.thread),
  });
  const threadEntriesById = new Map(
    threadEntries.map((thread) => [thread.id, thread]),
  );

  return {
    total: args.group.total,
    results: args.group.results.flatMap((result) => {
      const thread = threadEntriesById.get(result.thread.id);
      if (thread === undefined) {
        return [];
      }
      return [{ thread, matches: result.matches }];
    }),
  };
}

function buildThreadSearchResponse(
  deps: AppDeps,
  args: BuildThreadSearchResponseArgs,
): ThreadSearchResponse {
  return {
    active: buildThreadSearchGroupResponse(deps, { group: args.active }),
    archived: buildThreadSearchGroupResponse(deps, { group: args.archived }),
  };
}

export function registerThreadBaseRoutes(app: Hono, deps: AppDeps): void {
  const { get, post, patch, del } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.threads;

  get(routes.count, (context, query) => {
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
    const effectiveHostId = machineHostId ?? query.hostId;
    const result = countThreads(deps.db, {
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(effectiveHostId !== undefined ? { hostId: effectiveHostId } : {}),
      ...(machineHostId !== null
        ? { excludeCloud: true, excludeOriginPluginId: DIRECTOR_PLUGIN_ID }
        : {}),
      ...(query.providerId !== undefined
        ? { providerId: query.providerId }
        : {}),
      ...(query.projectId !== undefined ? { projectId: query.projectId } : {}),
      ...(query.parentThreadId === undefined
        ? {}
        : {
            parent:
              query.parentThreadId === THREAD_COUNT_ROOT_PARENT
                ? { kind: "root" as const }
                : query.parentThreadId === THREAD_COUNT_ANY_PARENT
                  ? { kind: "child" as const }
                  : {
                      kind: "id" as const,
                      parentThreadId: query.parentThreadId,
                    },
          }),
      ...(query.groupBy !== undefined ? { groupBy: query.groupBy } : {}),
      includeArchived: query.includeArchived === "true",
      archivedOnly: query.archivedOnly === "true",
      includeHidden: query.includeHidden === "true",
      includeMentionableHidden: query.includeMentionableHidden === "true",
    });
    const response: ThreadCountResponse = {
      total: result.total,
      ...(result.groups !== undefined ? { groups: result.groups } : {}),
    };
    return context.json(response);
  });

  get(routes.running, (context) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    const running = listRunningThreadsWithIntendedHosts(deps);
    if (machineHostId === null) {
      return context.json(running satisfies ThreadRunningResponse);
    }
    const scoped = running.filter((row) => {
      if (row.hostId !== machineHostId) return false;
      const thread = getThread(deps.db, row.id);
      return (
        thread !== null &&
        thread.executionTarget !== "cloud" &&
        thread.originPluginId !== DIRECTOR_PLUGIN_ID
      );
    });
    return context.json(scoped satisfies ThreadRunningResponse);
  });

  get(routes.byRequestId, (context, query) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    requirePublicProject(deps.db, query.projectId);
    const { state, thread } = findThreadByRequestId(
      deps,
      query.projectId,
      query.requestId,
    );
    if (
      machineHostId !== null &&
      thread !== null &&
      !threadBelongsToHost(deps.db, thread, machineHostId)
    ) {
      return context.json({
        state: "none",
        threadId: null,
        thread: null,
      } satisfies ThreadRequestLookupResponse);
    }
    return context.json({
      state,
      threadId: thread?.id ?? null,
      // A deleted thread is named, never shown, like GET /threads/:id.
      thread:
        thread && thread.deletedAt === null
          ? toThreadResponseFromThread(deps, { thread })
          : null,
    } satisfies ThreadRequestLookupResponse);
  });

  get(routes.list, (context, query) => {
    const { limit, offset } = parsePaginationQuery({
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
      requireThreadSection(deps, query.sectionId);
    }
    if (query.beforeId && query.sort !== "id") {
      throw new ApiError(400, "invalid_request", "beforeId needs sort=id");
    }
    const machineHostId = getCallerMachineHostId(deps, context);
    const threads = listThreadsWithPendingInteractionState(deps.db, {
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
      ...(machineHostId !== null
        ? {
            hostId: machineHostId,
            excludeCloud: true,
            excludeOriginPluginId: DIRECTOR_PLUGIN_ID,
          }
        : {}),
      includeHidden: query.includeHidden === "true",
      includeMentionableHidden: query.includeMentionableHidden === "true",
      archived:
        query.archived === undefined ? undefined : query.archived === "true",
      hasParent:
        query.hasParent === undefined ? undefined : query.hasParent === "true",
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(query.beforeId ? { beforeId: query.beforeId } : {}),
    });
    // Cloud threads carry model/effort on their session and omit lastActivityAt (#3294).
    const cloudRuns = cloudExecutions(
      deps.db,
      threads.flatMap((thread) =>
        thread.executionTarget === "cloud" ? [thread.id] : [],
      ),
    );
    return context.json(
      toThreadListEntryResponses(deps, { threads }).map((entry, index) => {
        const thread = threads[index];
        const isCloud = thread?.executionTarget === "cloud";
        const run = cloudRuns.get(entry.id);
        return {
          ...entry,
          lastActivityAt: isCloud ? null : (thread?.lastActivityAt ?? null),
          model:
            run?.model ??
            thread?.modelOverride ??
            (isCloud ? null : (thread?.lastTurnModel ?? null)),
          reasoningLevel:
            thread?.reasoningLevelOverride ??
            run?.reasoningLevel ??
            (isCloud ? null : (thread?.lastTurnReasoningLevel ?? null)),
          // Thread cleanup archives a Cloud thread only after a day asleep (#4458).
          ...(isCloud && asleepSince.has(entry.id)
            ? { asleepSince: asleepSince.get(entry.id)! }
            : {}),
        };
      }) satisfies ThreadListEntry[],
    );
  });

  get(routes.search, async (context, query) => {
    const searchQuery = query.query.trim();
    if (countNonWhitespaceChars(searchQuery) < 2) {
      throw new ApiError(
        400,
        "invalid_request",
        "query must contain at least two non-whitespace characters",
      );
    }
    const limitPerGroup = parseSearchLimitPerGroup(query.limitPerGroup);
    if (query.projectId) {
      requirePublicProject(deps.db, query.projectId);
    }
    const machineHostId = getCallerMachineHostId(deps, context);
    const filterOpts = {
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.hasParent ? { hasParent: query.hasParent === "true" } : {}),
      ...(machineHostId !== null
        ? {
            hostId: machineHostId,
            excludeCloud: true,
            excludeOriginPluginId: DIRECTOR_PLUGIN_ID,
          }
        : {}),
    };
    const filterThreadIds =
      deps.searchIndex &&
      (machineHostId !== null ||
        query.projectId !== undefined ||
        query.hasParent !== undefined)
        ? (machineHostId !== null
            ? deps.db
                .select({ id: threadsTable.id })
                .from(threadsTable)
                .innerJoin(
                  environmentsTable,
                  eq(environmentsTable.id, threadsTable.environmentId),
                )
                .where(
                  and(
                    isNull(threadsTable.deletedAt),
                    eq(threadsTable.visibility, "visible"),
                    eq(environmentsTable.hostId, machineHostId),
                    ne(threadsTable.executionTarget, "cloud"),
                    or(
                      isNull(threadsTable.originPluginId),
                      ne(threadsTable.originPluginId, DIRECTOR_PLUGIN_ID),
                    ),
                    query.projectId
                      ? eq(threadsTable.projectId, query.projectId)
                      : undefined,
                    query.hasParent === "true"
                      ? isNotNull(threadsTable.parentThreadId)
                      : query.hasParent === "false"
                        ? isNull(threadsTable.parentThreadId)
                        : undefined,
                  ),
                )
                .all()
            : deps.db
                .select({ id: threadsTable.id })
                .from(threadsTable)
                .where(
                  and(
                    isNull(threadsTable.deletedAt),
                    eq(threadsTable.visibility, "visible"),
                    query.projectId
                      ? eq(threadsTable.projectId, query.projectId)
                      : undefined,
                    query.hasParent === "true"
                      ? isNotNull(threadsTable.parentThreadId)
                      : query.hasParent === "false"
                        ? isNull(threadsTable.parentThreadId)
                        : undefined,
                  ),
                )
                .all()
          ).map((row) => row.id)
        : undefined;
    const workerMatches = deps.searchIndex
      ? await deps.searchIndex.search(searchQuery, {
          filterThreadIds,
          limitPerGroup,
        })
      : null;
    const searchResults =
      workerMatches !== null
        ? hydrateThreadSearchFromExternalMatches(deps.db, {
            limitPerGroup,
            query: searchQuery,
            rows: workerMatches,
            ...filterOpts,
          })
        : searchThreadsWithPendingInteractionState(deps.db, {
            query: searchQuery,
            limitPerGroup,
            ...filterOpts,
          });
    return context.json(
      buildThreadSearchResponse(deps, {
        ...searchResults,
      }) satisfies ThreadSearchResponse,
    );
  });

  post(routes.resolveMentions, (context, payload) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    const uniqueThreadIds = [...new Set(payload.threadIds)].filter((threadId) => {
      if (machineHostId === null) return true;
      const thread = getThread(deps.db, threadId);
      return (
        thread !== null && threadBelongsToHost(deps.db, thread, machineHostId)
      );
    });
    const rowsById = new Map(
      listThreadMentionRowsByIds(deps.db, uniqueThreadIds).map((thread) => [
        thread.id,
        thread,
      ]),
    );
    const resolved = uniqueThreadIds.flatMap((threadId) => {
      const thread = rowsById.get(threadId);
      if (thread === undefined) {
        return [];
      }
      return [
        {
          threadId: thread.id,
          projectId: thread.projectId,
          label: threadMentionLabel(thread),
        },
      ];
    });
    return context.json(resolved satisfies ResolveThreadMentionsResponse);
  });

  post(routes.create, async (context, payload) => {
    assertMachineThreadCreateAllowed(deps, context, payload);
    if (payload.sectionId) {
      requireThreadSection(deps, payload.sectionId);
    }
    const thread = await createThreadOnce(deps, {
      ...payload,
      origin: payload.origin,
    });
    if (payload.origin === "cli") noteRoomCliStart(deps.db, thread);
    // Only the spawn says where a Cloud thread runs: create already read it,
    // so reads that poll never pay for it (#3106).
    return context.json(
      {
        ...toThreadResponseFromThread(deps, { thread }),
        ...(thread.cloudDestination
          ? { cloudDestination: thread.cloudDestination }
          : {}),
      },
      201,
    );
  });

  post(routes.fork, async (context, payload) => {
    assertMachineThreadForkAllowed(deps, context, payload);
    const thread = await createThreadForkFromRequest(deps, payload);
    if (payload.origin === "cli") noteRoomCliStart(deps.db, thread);
    return context.json(toThreadResponseFromThread(deps, { thread }), 201);
  });

  get(routes.get, (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json({
      ...buildThreadResponse(deps, {
        includes: parseThreadIncludes(query),
        thread,
      }),
      dispatchingMessageCount: countClaimedQueuedThreadMessages(
        deps.db,
        thread.id,
      ),
      lastActivityAt:
        thread.executionTarget === "cloud"
          ? null
          : (thread.lastActivityAt ??
            listLatestEventTimesByThreadIds(deps.db, [thread.id]).get(
              thread.id,
            ) ??
            null),
    });
  });

  function getThreadChildSummary(thread: Thread): ThreadChildSummaryResponse {
    const nonDeletedChildCount = countNonDeletedAssignedChildThreads(deps.db, {
      parentThreadId: thread.id,
    });
    const runningThreadCount = listThreadWithDescendants(deps, thread).filter(
      (target) =>
        target.archivedAt === null &&
        (target.status === "starting" || target.status === "active"),
    ).length;
    return {
      nonDeletedChildCount,
      runningThreadCount,
    };
  }

  get(routes.childSummary, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(getThreadChildSummary(thread));
  });

  patch(routes.update, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (
      payload.parentThreadId &&
      payload.parentThreadId !== thread.parentThreadId
    ) {
      assertMachineThreadAllowed(deps, context, payload.parentThreadId);
      assertValidParentThread(deps, {
        childThreadId: thread.id,
        parentThreadId: payload.parentThreadId,
        cloudChild: isCloudThread(thread),
      });
    }

    // Another harness, or a Cloud model change its Core can't make in the session, moves the thread in place (ADR 0211).
    // Cloud Claude changes models in the same session, as Local does: the pick is saved now and rides the next prompt.
    const providerId = payload.providerId ?? thread.providerId;
    const switchTo = isCloudThread(thread)
      ? (normalizeCloudProvider(providerId, payload.model) ?? providerId)
      : providerId;
    const checkIdleSession = payload.idleSessionOnly ? () => {
      const current = requireSwitchableThread(deps, thread.id);
      if (current.providerId !== switchTo || current.executionTarget !== thread.executionTarget) {
        throw new ApiError(409, "thread_changed", "The thread changed. Choose a model from its current harness.");
      }
    } : undefined;
    checkIdleSession?.();
    let resend: HarnessSwitchResend | null = null;
    const model = typeof payload.model === "string" ? payload.model : null;
    // The Director's chat shows its model changes (ADR 20261216-234100). Every other thread switches silently.
    const before =
      model !== null && isMentionableHiddenThread(thread)
        ? (
            await tryResolveExistingThreadExecutionPlan(deps, {
              executionSource: "client/turn/requested",
              input: {},
              threadId: thread.id,
            }).catch(() => null)
          )?.resolvedExecution.model
        : undefined;
    const agentSwitch: AgentSwitch | undefined =
      model !== null &&
      before !== undefined &&
      (before !== model || switchTo !== thread.providerId)
        ? {
            from: { providerId: thread.providerId, model: before },
            to: { providerId: switchTo, model },
          }
        : undefined;
    const cloudModel =
      model !== null &&
      switchTo === thread.providerId &&
      isCloudThread(thread) &&
      model !== binding(deps.db, thread.id)?.model;
    const inSession =
      model !== null &&
      (cloudModel || (checkIdleSession && isCloudThread(thread))) &&
      payload.resend !== true &&
      (await cloudroom(deps).changeModel(
        thread,
        model,
        payload.reasoningLevel ?? null,
        checkIdleSession,
      ));
    if (checkIdleSession && isCloudThread(thread) && !inSession) {
      throw new ApiError(409, "cloudroom_unsupported", "This Cloud session cannot switch to that model in place.");
    }
    if (inSession) {
      if (agentSwitch) {
        appendThreadEvent(deps, {
          threadId: thread.id,
          environmentId: thread.environmentId,
          type: "system/operation",
          scope: threadScope(),
          data: {
            operation: THREAD_MODEL_SELECTION_OPERATION,
            operationId: createEventId(),
            status: "completed",
            message: `Selected ${agentSwitch.to.model} for the next turn.`,
            metadata: { agentSwitch },
          },
        });
      }
      deps.hub.notifyThread(thread.id, ["execution-options-changed"], {
        projectId: thread.projectId,
      });
    } else if (
      typeof payload.model === "string" &&
      (switchTo !== thread.providerId || cloudModel)
    ) {
      resend = await switchThreadHarness(
        deps,
        thread.id,
        {
          providerId: switchTo,
          model: payload.model,
          ...(payload.reasoningLevel !== undefined
            ? { reasoningLevel: payload.reasoningLevel }
            : {}),
        },
        { resend: payload.resend === true, agentSwitch },
      );
    } else if ("model" in payload || "reasoningLevel" in payload) {
      if (isCloudThread(thread)) {
        if ("reasoningLevel" in payload) {
          await cloudroom(deps).updateReasoningOverride(
            thread,
            payload.reasoningLevel ?? null,
          );
        }
      } else {
        await applyThreadExecutionOverride(deps, {
          thread,
          beforeSave: checkIdleSession,
          recordModelSelection: typeof payload.model === "string",
          agentSwitch,
          patch: {
            ...("model" in payload ? { model: payload.model } : {}),
            ...("reasoningLevel" in payload
              ? { reasoningLevel: payload.reasoningLevel }
              : {}),
          },
        });
      }
      deps.hub.notifyThread(thread.id, ["execution-options-changed"], {
        projectId: thread.projectId,
      });
    }

    const metadataUpdate: UpdateThreadInput = {};
    if ("title" in payload) {
      metadataUpdate.title = payload.title;
    }
    const sectionId = payload.sectionId;
    if (sectionId !== undefined) {
      if (sectionId !== null) {
        requireThreadSection(deps, sectionId);
      }
      metadataUpdate.sectionId = sectionId;
    } else if (
      payload.parentThreadId === null &&
      thread.parentThreadId !== null
    ) {
      metadataUpdate.sectionId =
        getThread(deps.db, thread.parentThreadId)?.sectionId ?? null;
    }
    if ("parentThreadId" in payload) {
      metadataUpdate.parentThreadId = payload.parentThreadId;
    }
    if ("visibility" in payload) {
      metadataUpdate.visibility = payload.visibility;
    }
    // The parent as committed now: `thread` predates the awaits above (#2281).
    const previous = getThread(deps.db, thread.id) ?? thread;
    const updated =
      Object.keys(metadataUpdate).length > 0
        ? updateThread(deps.db, deps.hub, thread.id, metadataUpdate)
        : requirePublicThread(deps.db, thread.id);
    if (!updated) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    if ("title" in payload) {
      cancelThreadTitleRetry(deps.db, thread.id);
      cancelTitleRecheck(thread.id);
    }

    if (
      payload.title &&
      payload.title !== thread.title &&
      !isCloudThread(updated) &&
      updated.environmentId
    ) {
      const environment = requireEnvironment(deps.db, updated.environmentId);
      if (environment.status === "ready" && environment.path) {
        dispatchThreadRenameCommand(deps, {
          environment: {
            id: environment.id,
            hostId: environment.hostId,
          },
          providerId: updated.providerId,
          threadId: updated.id,
          title: payload.title,
        });
      }
    }

    if ("parentThreadId" in payload) {
      await handleThreadOwnershipChange(deps, {
        previousThread: previous,
        updatedThread: updated,
      });
    }

    if (resend?.delivery === "failed") {
      throw new ApiError(
        502,
        "resend_failed",
        `Switched to ${updated.providerId}, but its first turn didn't start: ${resend.error}. The conversation is kept; send a message to continue.`,
      );
    }
    return context.json({
      ...toThreadResponseFromThread(deps, { thread: updated }),
      ...(resend ? { resend: resend.delivery } : {}),
    });
  });

  del(routes.delete, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    requireChildThreadsConfirmation({
      action: "delete",
      confirmed: payload.childThreadsConfirmed,
      deps,
      thread,
    });
    // Delete child threads and hidden forks too, the same set archive covers.
    for (const target of listThreadWithDescendants(deps, thread)) {
      // First: deleting on the Mac drops the record of which sandbox the thread used.
      if (isCloudThread(target)) cloudroom(deps).remove(target.id);
      deleteThreadOnMac(deps, target);
    }
    return context.json({ ok: true });
  });
}
