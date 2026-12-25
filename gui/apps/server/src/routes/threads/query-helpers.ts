import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import {
  environments as environmentsTable,
  getEnvironment,
  getThreadSectionById,
  THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT,
  THREAD_SEARCH_LIMIT_PER_GROUP_MAX,
  threads as threadsTable,
  type ThreadSearchResultGroup as DbThreadSearchResultGroup,
  type ThreadWithPendingInteractionState,
} from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  type Environment,
  type Thread,
  type ThreadListEntry,
} from "@cloudroom/domain";
import {
  threadIncludeOptionSchema,
  type ThreadGetQuery,
  type ThreadIncludeOption,
  type ThreadSearchResponse,
  type ThreadWithIncludesResponse,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { asleepSince } from "../../services/cloudroom/cloud-sync.js";
import { cloudExecutions } from "../../services/cloudroom/store.js";
import { toEnvironmentResponse } from "../../services/environments/environment-response.js";
import { getNonDestroyedHostWithStatus } from "../../services/lib/entity-lookup.js";
import { parseInteger } from "../../services/lib/validation.js";
import {
  toThreadListEntryResponses,
  toThreadResponseFromThread,
} from "../../services/threads/thread-runtime-display.js";
import type { AppDeps } from "../../types.js";

export function parseRequestedThreadIncludes(
  query: ThreadGetQuery,
): Set<ThreadIncludeOption> {
  const result = new Set<ThreadIncludeOption>();
  if (!query.include) {
    return result;
  }
  for (const part of query.include.split(",")) {
    result.add(threadIncludeOptionSchema.parse(part));
  }
  return result;
}

export function assertThreadSectionExists(
  deps: Pick<AppDeps, "db">,
  sectionId: string,
): void {
  if (!getThreadSectionById(deps.db, sectionId)) {
    throw new ApiError(404, "section_not_found", "Section not found");
  }
}

export function nonWhitespaceLength(value: string): number {
  return value.replaceAll(/\s/gu, "").length;
}

export function resolveMentionDisplayLabel(thread: {
  id: string;
  title: string | null;
  titleFallback: string | null;
}): string {
  const title = thread.title?.trim();
  if (title) {
    return thread.title!;
  }
  const fallback = thread.titleFallback?.trim();
  if (fallback) {
    return thread.titleFallback!;
  }
  return `Thread ${thread.id.slice(0, 8)}`;
}

export function parseValidatedSearchGroupLimit(
  rawLimit: string | undefined,
): number {
  if (rawLimit === undefined) {
    return THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT;
  }
  const parsed = parseInteger(rawLimit, "limitPerGroup");
  if (parsed <= 0) {
    throw new ApiError(
      400,
      "invalid_request",
      "limitPerGroup must be positive",
    );
  }
  if (parsed > THREAD_SEARCH_LIMIT_PER_GROUP_MAX) {
    throw new ApiError(
      400,
      "invalid_request",
      `limitPerGroup must be at most ${THREAD_SEARCH_LIMIT_PER_GROUP_MAX}`,
    );
  }
  return parsed;
}

export function hydrateThreadWithIncludes(
  deps: AppDeps,
  thread: Thread,
  includes: ReadonlySet<ThreadIncludeOption>,
): ThreadWithIncludesResponse {
  const payload: ThreadWithIncludesResponse = toThreadResponseFromThread(deps, {
    thread,
  });

  const needsEnvironment = includes.has("environment") || includes.has("host");
  let environment: Environment | null = null;
  if (needsEnvironment && thread.environmentId !== null) {
    const row = getEnvironment(deps.db, thread.environmentId);
    environment = row ? toEnvironmentResponse(row) : null;
  }

  if (includes.has("environment")) {
    payload.environment = environment;
  }
  if (includes.has("host")) {
    payload.host = environment
      ? getNonDestroyedHostWithStatus(deps, environment.hostId)
      : null;
  }
  return payload;
}

export function enrichThreadListEntries(
  deps: AppDeps,
  threads: readonly ThreadWithPendingInteractionState[],
): ThreadListEntry[] {
  const cloudIds: string[] = [];
  for (const thread of threads) {
    if (thread.executionTarget === "cloud") {
      cloudIds.push(thread.id);
    }
  }
  // Cloud threads carry model/effort on their session and omit lastActivityAt (#3294).
  const cloudRuns = cloudExecutions(deps.db, cloudIds);
  const baseEntries = toThreadListEntryResponses(deps, {
    threads: [...threads],
  });

  return baseEntries.map((entry, idx) => {
    const row = threads[idx];
    const isCloud = row?.executionTarget === "cloud";
    const activeRun = cloudRuns.get(entry.id);
    const asleep = isCloud ? asleepSince.get(entry.id) : undefined;

    return {
      ...entry,
      lastActivityAt: isCloud ? null : (row?.lastActivityAt ?? null),
      model:
        activeRun?.model ??
        row?.modelOverride ??
        (isCloud ? null : (row?.lastTurnModel ?? null)),
      reasoningLevel:
        row?.reasoningLevelOverride ??
        activeRun?.reasoningLevel ??
        (isCloud ? null : (row?.lastTurnReasoningLevel ?? null)),
      // Thread cleanup archives Cloud threads only after a full day asleep (#4458).
      ...(asleep !== undefined ? { asleepSince: asleep } : {}),
    };
  });
}

export function loadSearchCandidateThreadIds(
  deps: Pick<AppDeps, "db">,
  args: {
    hasParent?: "true" | "false";
    machineHostId: string | null;
    projectId?: string;
  },
): string[] | undefined {
  if (
    args.machineHostId === null &&
    args.projectId === undefined &&
    args.hasParent === undefined
  ) {
    return undefined;
  }

  const parentCondition =
    args.hasParent === "true"
      ? isNotNull(threadsTable.parentThreadId)
      : args.hasParent === "false"
        ? isNull(threadsTable.parentThreadId)
        : undefined;
  const projectCondition = args.projectId
    ? eq(threadsTable.projectId, args.projectId)
    : undefined;

  if (args.machineHostId !== null) {
    return deps.db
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
          eq(environmentsTable.hostId, args.machineHostId),
          ne(threadsTable.executionTarget, "cloud"),
          or(
            isNull(threadsTable.originPluginId),
            ne(threadsTable.originPluginId, DIRECTOR_PLUGIN_ID),
          ),
          projectCondition,
          parentCondition,
        ),
      )
      .all()
      .map((row) => row.id);
  }

  return deps.db
    .select({ id: threadsTable.id })
    .from(threadsTable)
    .where(
      and(
        isNull(threadsTable.deletedAt),
        eq(threadsTable.visibility, "visible"),
        projectCondition,
        parentCondition,
      ),
    )
    .all()
    .map((row) => row.id);
}

function hydrateSearchGroup(
  deps: AppDeps,
  group: DbThreadSearchResultGroup,
): ThreadSearchResponse["active"] {
  const entries = toThreadListEntryResponses(deps, {
    threads: group.results.map((item) => item.thread),
  });
  const byId = new Map(entries.map((entry) => [entry.id, entry]));

  const results: ThreadSearchResponse["active"]["results"] = [];
  for (const item of group.results) {
    const entry = byId.get(item.thread.id);
    if (entry) {
      results.push({ matches: item.matches, thread: entry });
    }
  }
  return { results, total: group.total };
}

export function formatThreadSearchResponse(
  deps: AppDeps,
  groups: {
    active: DbThreadSearchResultGroup;
    archived: DbThreadSearchResultGroup;
  },
): ThreadSearchResponse {
  return {
    active: hydrateSearchGroup(deps, groups.active),
    archived: hydrateSearchGroup(deps, groups.archived),
  };
}
