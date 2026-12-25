import {
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type {
  ReasoningLevel,
  ServiceTier,
  ThreadOriginKind,
  ThreadStatus,
} from "@cloudroom/domain";
import { DIRECTOR_PLUGIN_ID } from "@cloudroom/domain";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import {
  environments,
  pendingInteractions,
  projects,
  threads,
} from "../schema.js";
import {
  allOf,
  countRows,
  findManyRows,
  findOneRow,
  findProjectedOne,
  updateOneRow,
  type FilterPart,
} from "./table-ops.js";

export type ThreadDb = DbConnection | DbTransaction;
export type ThreadRow = typeof threads.$inferSelect;

export interface ThreadMentionRow {
  id: string;
  projectId: string;
  title: string | null;
  titleFallback: string | null;
}

export interface ListThreadsOptions {
  status?: ThreadStatus;
  providerId?: string;
  executionTarget?: "local" | "cloud";
  pinned?: boolean;
  sort?: "updated" | "created" | "id";
  projectId?: string;
  environmentId?: string;
  archived?: boolean;
  sectionId?: string;
  unsectioned?: boolean;
  parentThreadId?: string;
  hasParent?: boolean;
  sourceThreadId?: string;
  originKind?: ThreadOriginKind;
  originPluginId?: string;
  limit?: number;
  offset?: number;
  beforeId?: string;
  includeHidden?: boolean;
  includeMentionableHidden?: boolean;
  hostId?: string;
  excludeCloud?: boolean;
  excludeOriginPluginId?: string;
}

export interface ListThreadsForProjectsOptions {
  projectIds: readonly string[];
  archived?: boolean;
  hostId?: string;
  excludeCloud?: boolean;
  excludeOriginPluginId?: string;
}

export interface ThreadWithPendingInteractionState extends ThreadRow {
  environmentBranchName: string | null;
  environmentHostId: string | null;
  environmentIsWorktree: boolean | null;
  environmentName: string | null;
  environmentPath: string | null;
  environmentProviderId: string | null;
  hasPendingInteraction: boolean;
}

interface RawThreadWithPendingRow extends ThreadRow {
  environmentBranchName: string | null;
  environmentHostId: string | null;
  environmentIsWorktree: boolean | null;
  environmentName: string | null;
  environmentPath: string | null;
  environmentProviderId: string | null;
  hasPendingInteraction: number;
}

export interface CountLiveThreadsInEnvironmentArgs {
  environmentId: string;
  excludeThreadId?: string;
}

export interface ListLiveThreadsInEnvironmentArgs {
  environmentId: string;
}

export interface CountNonDeletedAssignedChildThreadsArgs {
  parentThreadId: string;
}

export interface ListUnarchivedHiddenSourceThreadsArgs {
  sourceThreadId: string;
}

export interface ListUnarchivedAssignedChildThreadsArgs {
  parentThreadId: string;
}

export interface ListNonDeletedChildThreadsArgs {
  parentThreadId: string;
}

export interface ListThreadEnvironmentAssignmentsOnHostArgs {
  hostId: string;
  threadIds: readonly string[];
}

export interface ListHostThreadIdsArgs {
  hostId: string;
}

export interface ListActiveHostThreadsArgs {
  hostId: string;
}

export interface ThreadEnvironmentAssignmentRow {
  environmentId: string;
  threadId: string;
}

export type CountThreadsGroupBy = "host" | "provider" | "project";

export interface CountThreadsOptions {
  status?: ThreadStatus;
  hostId?: string;
  providerId?: string;
  projectId?: string;
  parent?:
    | { kind: "root" }
    | { kind: "child" }
    | { kind: "id"; parentThreadId: string };
  groupBy?: CountThreadsGroupBy;
  includeArchived?: boolean;
  archivedOnly?: boolean;
  includeHidden?: boolean;
  includeMentionableHidden?: boolean;
  excludeCloud?: boolean;
  excludeOriginPluginId?: string;
  createdAfter?: number;
}

export interface ThreadCountGroupRow {
  key: string | null;
  count: number;
}

export interface CountThreadsResult {
  total: number;
  groups?: ThreadCountGroupRow[];
}

export interface RunningThreadRow {
  id: string;
  hostId: string | null;
}

export interface ThreadExecutionOverride {
  modelOverride: string | null;
  reasoningLevelOverride: ReasoningLevel | null;
}

export interface SetThreadExecutionOverrideInput {
  threadId: string;
  modelOverride?: string | null;
  reasoningLevelOverride?: ReasoningLevel | null;
  serviceTierOverride?: ServiceTier;
}

export interface SetThreadStartupContextInput {
  threadId: string;
  startupContext: string | null;
}

const ACTIVE_SLOT_STATUSES: ThreadStatus[] = ["starting", "active"];

export function nonDeletedThreads(...parts: FilterPart[]): SQL | undefined {
  return allOf(...parts, isNull(threads.deletedAt));
}

export function liveThreads(...parts: FilterPart[]): SQL | undefined {
  return nonDeletedThreads(...parts, isNull(threads.archivedAt));
}

export function pinnedThreadWhere(): SQL | undefined {
  return nonDeletedThreads(
    eq(threads.visibility, "visible"),
    isNotNull(threads.pinnedAt),
    isNotNull(threads.pinSortKey),
  );
}

export function getFirstPinnedThread(db: DbQueryConnection): ThreadRow | null {
  return findOneRow(db, threads, pinnedThreadWhere(), [
    asc(threads.pinSortKey),
    asc(threads.id),
  ]);
}

export function extractTopLevelPinnedThreads<
  TThread extends Pick<ThreadRow, "id" | "parentThreadId">,
>(pinned: readonly TThread[]): TThread[] {
  const pinnedIds = new Set(pinned.map((t) => t.id));
  return pinned.filter(
    (t) => t.parentThreadId === null || !pinnedIds.has(t.parentThreadId),
  );
}

export function threadWithPendingInteractionBaseQuery(db: DbConnection) {
  return db
    .select({
      ...getTableColumns(threads),
      environmentBranchName: environments.branchName,
      environmentHostId: environments.hostId,
      environmentIsWorktree: environments.isWorktree,
      environmentName: environments.name,
      environmentPath: environments.path,
      environmentProviderId: environments.environmentProviderId,
      hasPendingInteraction: sql<number>`EXISTS (SELECT 1 FROM ${pendingInteractions} WHERE ${pendingInteractions.threadId} = ${threads.id} AND ${pendingInteractions.status} = 'pending')`,
    })
    .from(threads)
    .leftJoin(environments, eq(threads.environmentId, environments.id));
}

export function mapThreadWithPendingInteractionState(
  raw: RawThreadWithPendingRow,
): ThreadWithPendingInteractionState {
  return { ...raw, hasPendingInteraction: raw.hasPendingInteraction > 0 };
}

function visibilityPredicate(options: {
  includeHidden?: boolean;
  includeMentionableHidden?: boolean;
}): SQL | undefined {
  if (options.includeHidden === true) {
    return undefined;
  }
  if (options.includeMentionableHidden === true) {
    return or(
      eq(threads.visibility, "visible"),
      allOf(
        eq(threads.visibility, "hidden"),
        eq(threads.originPluginId, DIRECTOR_PLUGIN_ID),
        isNull(threads.parentThreadId),
      ),
    );
  }
  return eq(threads.visibility, "visible");
}

function optionalBoolNullFilter(
  col: typeof threads.archivedAt | typeof threads.pinnedAt | typeof threads.parentThreadId,
  value: boolean | undefined,
): SQL | undefined {
  if (value === true) return isNotNull(col);
  if (value === false) return isNull(col);
  return undefined;
}

function commonExclusionFilters(options: {
  excludeCloud?: boolean;
  excludeOriginPluginId?: string;
  hostId?: string;
}): FilterPart[] {
  return [
    options.hostId !== undefined ? eq(environments.hostId, options.hostId) : undefined,
    options.excludeCloud === true ? ne(threads.executionTarget, "cloud") : undefined,
    options.excludeOriginPluginId !== undefined
      ? or(
          isNull(threads.originPluginId),
          ne(threads.originPluginId, options.excludeOriginPluginId),
        )
      : undefined,
  ];
}

function threadOrdering(options: {
  archived?: boolean;
  sort?: "updated" | "created" | "id";
}) {
  if (options.sort === "updated") {
    return [desc(threads.updatedAt), desc(threads.id)];
  }
  if (options.sort === "created") {
    return [desc(threads.createdAt), desc(threads.id)];
  }
  if (options.sort === "id") {
    return [desc(threads.id)];
  }
  if (options.archived === true) {
    return [desc(threads.archivedAt), desc(threads.id)];
  }
  return [
    asc(threads.projectId),
    asc(sql`CASE WHEN ${threads.pinnedAt} IS NOT NULL THEN 0 ELSE 1 END`),
    asc(sql`CASE WHEN ${threads.pinnedAt} IS NOT NULL THEN ${threads.pinSortKey} END`),
    asc(sql`CASE WHEN ${threads.pinnedAt} IS NOT NULL THEN ${threads.id} END`),
    desc(threads.createdAt),
    desc(threads.id),
  ];
}

export function getThread(db: ThreadDb, id: string): ThreadRow | null {
  return findOneRow(db, threads, eq(threads.id, id));
}

export function listThreadMentionRowsByIds(
  db: DbQueryConnection,
  threadIds: readonly string[],
): ThreadMentionRow[] {
  if (threadIds.length === 0) {
    return [];
  }
  return db
    .select({
      id: threads.id,
      projectId: threads.projectId,
      title: threads.title,
      titleFallback: threads.titleFallback,
    })
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .where(
      nonDeletedThreads(
        inArray(threads.id, [...threadIds]),
        isNull(projects.deletedAt),
      ),
    )
    .all();
}

export function listActiveVisiblePinnedThreadRoots(
  db: DbQueryConnection,
): ThreadRow[] {
  return extractTopLevelPinnedThreads(
    findManyRows(db, threads, {
      where: liveThreads(pinnedThreadWhere()),
      orderBy: [asc(threads.pinSortKey), asc(threads.id)],
    }),
  );
}

export function listActiveVisiblePinnedThreadRootsWithPendingInteractionState(
  db: DbConnection,
): ThreadWithPendingInteractionState[] {
  const rows = threadWithPendingInteractionBaseQuery(db)
    .where(liveThreads(pinnedThreadWhere()))
    .orderBy(asc(threads.pinSortKey), asc(threads.id))
    .all()
    .map(mapThreadWithPendingInteractionState);
  return extractTopLevelPinnedThreads(rows);
}

export function countThreads(
  db: DbQueryConnection,
  options: CountThreadsOptions,
): CountThreadsResult {
  const needsEnvJoin =
    options.hostId !== undefined || options.groupBy === "host";
  const parentFilter =
    options.parent === undefined
      ? undefined
      : options.parent.kind === "root"
        ? isNull(threads.parentThreadId)
        : options.parent.kind === "child"
          ? isNotNull(threads.parentThreadId)
          : eq(threads.parentThreadId, options.parent.parentThreadId);

  const archivedFilter =
    options.archivedOnly === true
      ? isNotNull(threads.archivedAt)
      : options.includeArchived === true
        ? undefined
        : isNull(threads.archivedAt);

  const where = nonDeletedThreads(
    archivedFilter,
    visibilityPredicate(options),
    options.status !== undefined ? eq(threads.status, options.status) : undefined,
    options.providerId !== undefined
      ? eq(threads.providerId, options.providerId)
      : undefined,
    options.projectId !== undefined
      ? eq(threads.projectId, options.projectId)
      : undefined,
    parentFilter,
    options.createdAfter !== undefined
      ? gte(threads.createdAt, options.createdAfter)
      : undefined,
    ...commonExclusionFilters(options),
  );

  if (options.groupBy === undefined) {
    if (!needsEnvJoin) {
      return { total: countRows(db, threads, where) };
    }
    const row = db
      .select({ total: count() })
      .from(threads)
      .leftJoin(environments, eq(environments.id, threads.environmentId))
      .where(where)
      .get();
    return { total: row?.total ?? 0 };
  }

  const keyColumn =
    options.groupBy === "host"
      ? environments.hostId
      : options.groupBy === "provider"
        ? threads.providerId
        : threads.projectId;

  const base = db.select({ key: keyColumn, total: count() }).from(threads).$dynamic();
  const joined = needsEnvJoin
    ? base.leftJoin(environments, eq(environments.id, threads.environmentId))
    : base;
  const groups = joined
    .where(where)
    .groupBy(keyColumn)
    .all()
    .map((row) => ({ key: row.key ?? null, count: row.total }));
  return {
    total: groups.reduce((sum, g) => sum + g.count, 0),
    groups,
  };
}

export function listRunningThreads(db: DbQueryConnection): RunningThreadRow[] {
  return db
    .select({ id: threads.id, hostId: environments.hostId })
    .from(threads)
    .leftJoin(environments, eq(environments.id, threads.environmentId))
    .where(liveThreads(inArray(threads.status, ACTIVE_SLOT_STATUSES)))
    .orderBy(asc(threads.id))
    .all()
    .map((row) => ({ id: row.id, hostId: row.hostId ?? null }));
}

export function listThreadsWithPendingInteractionState(
  db: DbConnection,
  options: ListThreadsOptions,
): ThreadWithPendingInteractionState[] {
  const filters = nonDeletedThreads(
    options.status ? eq(threads.status, options.status) : undefined,
    options.providerId ? eq(threads.providerId, options.providerId) : undefined,
    options.executionTarget
      ? eq(threads.executionTarget, options.executionTarget)
      : undefined,
    optionalBoolNullFilter(threads.pinnedAt, options.pinned),
    options.projectId ? eq(threads.projectId, options.projectId) : undefined,
    options.environmentId
      ? eq(threads.environmentId, options.environmentId)
      : undefined,
    options.sectionId ? eq(threads.sectionId, options.sectionId) : undefined,
    options.unsectioned ? isNull(threads.sectionId) : undefined,
    visibilityPredicate(options),
    options.parentThreadId
      ? eq(threads.parentThreadId, options.parentThreadId)
      : undefined,
    options.sourceThreadId
      ? eq(threads.sourceThreadId, options.sourceThreadId)
      : undefined,
    options.originKind ? eq(threads.originKind, options.originKind) : undefined,
    options.originPluginId
      ? eq(threads.originPluginId, options.originPluginId)
      : undefined,
    optionalBoolNullFilter(threads.archivedAt, options.archived),
    optionalBoolNullFilter(threads.parentThreadId, options.hasParent),
    ...commonExclusionFilters(options),
  );

  // Unary `+` keeps SQLite seeking on the primary key when cursor-paginating by id.
  const where =
    options.sort === "id"
      ? allOf(
          options.beforeId !== undefined ? lt(threads.id, options.beforeId) : undefined,
          sql`+(${filters})`,
        )
      : filters;

  let query = threadWithPendingInteractionBaseQuery(db)
    .where(where)
    .orderBy(...threadOrdering(options))
    .$dynamic();

  if (options.limit !== undefined) {
    query = query.limit(options.limit);
  }
  if (options.offset !== undefined) {
    query = query.offset(options.offset);
  }
  return query.all().map(mapThreadWithPendingInteractionState);
}

export function listThreadsWithPendingInteractionStateForProjects(
  db: DbConnection,
  options: ListThreadsForProjectsOptions,
): ThreadWithPendingInteractionState[] {
  if (options.projectIds.length === 0) {
    return [];
  }
  return threadWithPendingInteractionBaseQuery(db)
    .where(
      nonDeletedThreads(
        inArray(threads.projectId, [...options.projectIds]),
        eq(threads.visibility, "visible"),
        optionalBoolNullFilter(threads.archivedAt, options.archived),
        ...commonExclusionFilters(options),
      ),
    )
    .orderBy(...threadOrdering({ archived: options.archived }))
    .all()
    .map(mapThreadWithPendingInteractionState);
}

export function countLiveThreadsInEnvironment(
  db: ThreadDb,
  args: CountLiveThreadsInEnvironmentArgs,
): number {
  return countRows(
    db,
    threads,
    liveThreads(
      eq(threads.environmentId, args.environmentId),
      args.excludeThreadId ? ne(threads.id, args.excludeThreadId) : undefined,
    ),
  );
}

export function listLiveThreadsInEnvironment(
  db: ThreadDb,
  args: ListLiveThreadsInEnvironmentArgs,
): ThreadRow[] {
  return findManyRows(db, threads, {
    where: liveThreads(eq(threads.environmentId, args.environmentId)),
    orderBy: [desc(threads.createdAt)],
  });
}

export function countNonDeletedAssignedChildThreads(
  db: DbConnection,
  args: CountNonDeletedAssignedChildThreadsArgs,
): number {
  return countRows(
    db,
    threads,
    nonDeletedThreads(eq(threads.parentThreadId, args.parentThreadId)),
  );
}

export function listUnarchivedAssignedChildThreads(
  db: ThreadDb,
  args: ListUnarchivedAssignedChildThreadsArgs,
): ThreadRow[] {
  return findManyRows(db, threads, {
    where: liveThreads(eq(threads.parentThreadId, args.parentThreadId)),
  });
}

export function listUnarchivedHiddenSourceThreads(
  db: ThreadDb,
  args: ListUnarchivedHiddenSourceThreadsArgs,
): ThreadRow[] {
  return findManyRows(db, threads, {
    where: liveThreads(
      eq(threads.sourceThreadId, args.sourceThreadId),
      eq(threads.visibility, "hidden"),
      isNull(threads.parentThreadId),
    ),
  });
}

export function listHiddenSourceThreads(
  db: ThreadDb,
  args: ListUnarchivedHiddenSourceThreadsArgs,
): ThreadRow[] {
  return findManyRows(db, threads, {
    where: nonDeletedThreads(
      eq(threads.sourceThreadId, args.sourceThreadId),
      eq(threads.visibility, "hidden"),
      isNull(threads.parentThreadId),
    ),
  });
}

export function listNonDeletedChildThreads(
  db: ThreadDb,
  args: ListNonDeletedChildThreadsArgs,
): ThreadRow[] {
  return findManyRows(db, threads, {
    where: nonDeletedThreads(eq(threads.parentThreadId, args.parentThreadId)),
  });
}

export function listThreadEnvironmentAssignmentsOnHost(
  db: DbConnection,
  args: ListThreadEnvironmentAssignmentsOnHostArgs,
): ThreadEnvironmentAssignmentRow[] {
  if (args.threadIds.length === 0) {
    return [];
  }
  return db
    .select({ threadId: threads.id, environmentId: environments.id })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      allOf(
        inArray(threads.id, [...args.threadIds]),
        eq(environments.hostId, args.hostId),
      ),
    )
    .all();
}

export function listHostThreadIds(
  db: DbConnection,
  args: ListHostThreadIdsArgs,
): string[] {
  return db
    .select({ id: threads.id })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(eq(environments.hostId, args.hostId))
    .all()
    .map((row) => row.id);
}

export function listActiveHostThreads(
  db: DbConnection,
  args: ListActiveHostThreadsArgs,
): ThreadRow[] {
  return db
    .select(getTableColumns(threads))
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      nonDeletedThreads(
        eq(environments.hostId, args.hostId),
        eq(threads.status, "active"),
      ),
    )
    .all();
}

export function getThreadExecutionOverride(
  db: ThreadDb,
  id: string,
): ThreadExecutionOverride | null {
  return findProjectedOne<ThreadExecutionOverride>(
    db,
    threads,
    {
      modelOverride: threads.modelOverride,
      reasoningLevelOverride: threads.reasoningLevelOverride,
    },
    eq(threads.id, id),
  );
}

/** The speed picked for a thread. Null: never picked, so its last turn's applies. */
export function getThreadSpeed(db: ThreadDb, id: string): ServiceTier | null {
  const columns = { speed: threads.serviceTierOverride };
  return db.select(columns).from(threads).where(eq(threads.id, id)).get()?.speed ?? null;
}

export function setThreadExecutionOverride(
  db: ThreadDb,
  input: SetThreadExecutionOverrideInput,
): ThreadRow | null {
  const patch: Partial<typeof threads.$inferInsert> = {
    updatedAt: Date.now(),
    ...("modelOverride" in input ? { modelOverride: input.modelOverride } : {}),
    ...("reasoningLevelOverride" in input
      ? { reasoningLevelOverride: input.reasoningLevelOverride }
      : {}),
    ...(input.serviceTierOverride
      ? { serviceTierOverride: input.serviceTierOverride }
      : {}),
  };
  return updateOneRow(db, threads, eq(threads.id, input.threadId), patch);
}

export function setThreadStartupContext(
  db: ThreadDb,
  input: SetThreadStartupContextInput,
): ThreadRow | null {
  return updateOneRow(db, threads, eq(threads.id, input.threadId), {
    startupContext: input.startupContext,
    updatedAt: Date.now(),
  });
}

export function getThreadStartupContext(
  db: DbQueryConnection,
  threadId: string,
): string | null {
  return (
    findProjectedOne<{ startupContext: string | null }>(
      db,
      threads,
      { startupContext: threads.startupContext },
      eq(threads.id, threadId),
    )?.startupContext ?? null
  );
}
