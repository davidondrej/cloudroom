import { eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { EnvironmentProviderSelection } from "@cloudroom/domain";
import type { DbConnection, DbTransaction } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createEnvironmentId } from "../ids.js";
import { environments, terminalSessions, threads } from "../schema.js";
import { listActiveBackgroundTaskCountsByThreadIds } from "./event-background-and-usage-queries.js";
import { hostPathEquals, sameHostPath } from "./host-path-sql.js";
import {
  allOf,
  findManyRows,
  findOneRow,
  findProjectedMany,
  insertOneRow,
  rowExists,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";

type EnvironmentDb = DbConnection | DbTransaction;
type EnvironmentRow = typeof environments.$inferSelect;

export interface MoveCheckoutEnvironmentsArgs {
  checkoutProviderId: string;
  fromPath: string;
  hostId: string;
  projectId: string;
  toPath: string;
}

const RESTORABLE_LOCAL_SUBQUERY = sql`exists (
  select 1 from ${threads}
  where ${threads.environmentId} = ${environments.id}
    and ${threads.archivedAt} is not null
    and ${threads.deletedAt} is null
    and ${threads.executionTarget} = 'local'
)`;

function quietEnvironmentPredicate(since: number) {
  return sql`not exists (
    select 1 from ${threads}
    where ${threads.environmentId} = ${environments.id}
      and ${threads.deletedAt} is null
      and (
        ${threads.status} not in ('idle', 'error')
        or (
          ${threads.archivedAt} is null
          and (${threads.pinnedAt} is not null or ${threads.updatedAt} > ${since})
        )
      )
  ) and not exists (
    select 1 from ${terminalSessions}
    where ${terminalSessions.environmentId} = ${environments.id}
      and ${terminalSessions.status} <> 'exited'
  )`;
}

function loadEnvById(db: EnvironmentDb, id: string): EnvironmentRow | null {
  return findOneRow(db, environments, eq(environments.id, id));
}

function preparationMatches(
  current: EnvironmentRow | null,
  expected: EnvironmentRow,
): current is EnvironmentRow {
  return (
    current !== null &&
    current.attempt === expected.attempt &&
    current.ownerThreadId === expected.ownerThreadId
  );
}

function rewriteSelectionPath(
  selection: EnvironmentProviderSelection | null,
  fromPath: string,
  toPath: string,
): EnvironmentProviderSelection | undefined {
  const inputs = selection?.inputs;
  if (
    !selection ||
    !inputs ||
    typeof inputs !== "object" ||
    Array.isArray(inputs) ||
    typeof inputs.path !== "string" ||
    !sameHostPath(inputs.path, fromPath)
  ) {
    return undefined;
  }
  return { ...selection, inputs: { ...inputs, path: toPath } };
}

export function getPreparingEnvironment(
  db: EnvironmentDb,
  threadId: string,
): EnvironmentRow | null {
  return findOneRow(db, environments, eq(environments.ownerThreadId, threadId));
}

export function reserveEnvironment(
  db: EnvironmentDb,
  input: Omit<typeof environments.$inferInsert, "id" | "createdAt" | "updatedAt">,
): EnvironmentRow {
  return db.transaction((tx) => {
    if (input.ownerThreadId == null) {
      throw new Error("Missing environment preparation owner");
    }
    const existing = getPreparingEnvironment(tx, input.ownerThreadId);
    const now = Date.now();
    if (existing !== null) {
      if (existing.teardownStatus !== "removed") {
        throw new Error("Previous environment cleanup is incomplete");
      }
      return updateOneRow(tx, environments, eq(environments.id, existing.id), {
        ...input,
        path: null,
        resource: null,
        claimPath: null,
        teardownStatus: null,
        teardownMessage: null,
        teardownAttempt: 0,
        retireAt: null,
        pendingLog: "",
        updatedAt: now,
      })!;
    }
    return insertOneRow(tx, environments, {
      ...input,
      id: createEnvironmentId(),
      createdAt: now,
      updatedAt: now,
    });
  });
}

export function updatePreparingEnvironment(
  db: EnvironmentDb,
  row: EnvironmentRow,
): boolean {
  const ownerFilter =
    row.ownerThreadId === null
      ? isNull(environments.ownerThreadId)
      : eq(environments.ownerThreadId, row.ownerThreadId);

  return (
    updateManyRows(
      db,
      environments,
      allOf(
        eq(environments.id, row.id),
        ownerFilter,
        eq(environments.attempt, row.attempt),
      ),
      { ...row, updatedAt: Date.now() },
    ) > 0
  );
}

export function listProviderLifecycleEnvironments(
  db: EnvironmentDb,
  providerId: string,
): EnvironmentRow[] {
  return findManyRows(db, environments, {
    where: allOf(
      eq(environments.environmentProviderId, providerId),
      or(
        isNull(environments.ownerThreadId),
        isNotNull(environments.teardownStatus),
      ),
      sql`(${environments.retireAt} is not null or ${environments.teardownStatus} is not null or not exists (select 1 from ${threads} where ${threads.environmentId} = ${environments.id} and ${threads.archivedAt} is null and ${threads.deletedAt} is null))`,
      or(
        ne(environments.status, "destroyed"),
        isNull(environments.teardownStatus),
        ne(environments.teardownStatus, "removed"),
      ),
      or(
        isNull(environments.parkedAt),
        isNotNull(environments.teardownStatus),
        sql`not ${RESTORABLE_LOCAL_SUBQUERY}`,
      ),
    ),
  });
}

export function environmentHasRestorableThreads(
  db: EnvironmentDb,
  environmentId: string,
): boolean {
  return rowExists(
    db,
    threads,
    allOf(
      eq(threads.environmentId, environmentId),
      isNotNull(threads.archivedAt),
      isNull(threads.deletedAt),
      eq(threads.executionTarget, "local"),
    ),
  );
}

export function environmentHasLiveThreads(
  db: EnvironmentDb,
  environmentId: string,
): boolean {
  return rowExists(
    db,
    threads,
    allOf(
      eq(threads.environmentId, environmentId),
      or(
        allOf(isNull(threads.archivedAt), isNull(threads.deletedAt)),
        eq(threads.status, "stopping"),
        eq(threads.status, "active"),
      ),
    ),
  );
}

export function environmentIsQuiet(
  db: EnvironmentDb,
  environmentId: string,
  since: number,
): boolean {
  return rowExists(
    db,
    environments,
    allOf(eq(environments.id, environmentId), quietEnvironmentPredicate(since)),
  );
}

export function listQuietOpenEnvironments(
  db: EnvironmentDb,
  args: { hostId: string; providerId: string; since: number; limit: number },
): string[] {
  const newestThreadTouch = sql`(select max(${threads.updatedAt}) from ${threads} where ${threads.environmentId} = ${environments.id})`;
  return findProjectedMany<{ id: string }>(
    db,
    environments,
    { id: environments.id },
    {
      where: allOf(
        eq(environments.hostId, args.hostId),
        eq(environments.environmentProviderId, args.providerId),
        eq(environments.status, "ready"),
        isNull(environments.ownerThreadId),
        isNull(environments.teardownStatus),
        isNull(environments.parkedAt),
        isNotNull(environments.path),
        sql`exists (select 1 from ${threads} where ${threads.environmentId} = ${environments.id} and ${threads.archivedAt} is null and ${threads.deletedAt} is null)`,
        sql`${environments.updatedAt} <= ${args.since}`,
        quietEnvironmentPredicate(args.since),
      ),
      orderBy: [newestThreadTouch],
      limit: args.limit,
    },
  ).map((row) => row.id);
}

export function releaseFinishedEnvironmentPreparationOwners(
  db: EnvironmentDb,
): void {
  updateManyRows(
    db,
    environments,
    allOf(
      eq(environments.teardownStatus, "removed"),
      sql`not exists (select 1 from ${threads} where ${threads.id} = ${environments.ownerThreadId} and ${threads.deletedAt} is null)`,
    ),
    { ownerThreadId: null },
  );
}

export function findEnvironmentPathClaim(
  db: EnvironmentDb,
  hostId: string,
  path: string | null,
  owner: EnvironmentRow | null,
): EnvironmentRow | null {
  return findOneRow(
    db,
    environments,
    allOf(
      eq(environments.hostId, hostId),
      path === null
        ? isNotNull(environments.claimPath)
        : hostPathEquals(environments.claimPath, path),
      owner === null ? undefined : ne(environments.id, owner.id),
      ne(environments.status, "destroyed"),
    ),
  );
}

export function claimEnvironmentPath(
  db: DbConnection,
  provisioning: EnvironmentRow,
  path: string,
  allowCancelled = false,
): boolean {
  return db.transaction(
    (tx) => {
      const current = loadEnvById(tx, provisioning.id);
      if (!preparationMatches(current, provisioning)) {
        return false;
      }
      const eligible =
        current.status === "creating" ||
        (allowCancelled && current.teardownStatus === "running");
      if (!eligible) {
        return false;
      }
      if (current.claimPath !== null && !sameHostPath(current.claimPath, path)) {
        return false;
      }
      if (findEnvironmentPathClaim(tx, current.hostId, path, current) !== null) {
        return false;
      }
      return updatePreparingEnvironment(tx, { ...current, claimPath: path });
    },
    { behavior: "immediate" },
  );
}

export function findEnvironmentSharingPath(
  db: EnvironmentDb,
  owner: EnvironmentRow & { path: string },
): EnvironmentRow | null {
  const byPath = findOneRow(
    db,
    environments,
    allOf(
      eq(environments.hostId, owner.hostId),
      hostPathEquals(environments.path, owner.path),
      ne(environments.id, owner.id),
      ne(environments.status, "destroyed"),
    ),
  );
  return byPath ?? findEnvironmentPathClaim(db, owner.hostId, owner.path, owner);
}

export function moveCheckoutEnvironments(
  db: DbConnection,
  notifier: DbNotifier,
  args: MoveCheckoutEnvironmentsArgs,
): "busy" | "moved" {
  const isCheckoutEnv = or(
    isNull(environments.environmentProviderId),
    eq(environments.environmentProviderId, args.checkoutProviderId),
  );

  const result = db.transaction(
    (tx) => {
      const sourceEnvs = findManyRows(tx, environments, {
        where: allOf(
          eq(environments.projectId, args.projectId),
          eq(environments.hostId, args.hostId),
          hostPathEquals(environments.path, args.fromPath),
          inArray(environments.status, ["ready", "error"]),
          isNull(environments.teardownStatus),
          isCheckoutEnv,
        ),
      });
      if (sourceEnvs.length === 0) {
        return { envIds: [] as string[], threadIds: [] as string[] };
      }

      const envThreads = findProjectedMany<{
        id: string;
        status: string;
      }>(
        tx,
        threads,
        { id: threads.id, status: threads.status },
        {
          where: inArray(
            threads.environmentId,
            sourceEnvs.map((e) => e.id),
          ),
        },
      );
      if (
        envThreads.some(
          (t) =>
            t.status === "starting" ||
            t.status === "active" ||
            t.status === "stopping",
        )
      ) {
        return "busy" as const;
      }
      if (
        envThreads.length > 0 &&
        listActiveBackgroundTaskCountsByThreadIds(tx, {
          threadIds: envThreads.map((t) => t.id),
        }).length > 0
      ) {
        return "busy" as const;
      }

      const envIds: string[] = [];
      const threadIds: string[] = [];
      for (const env of sourceEnvs) {
        const dest = findOneRow(
          tx,
          environments,
          allOf(
            eq(environments.projectId, args.projectId),
            eq(environments.hostId, args.hostId),
            hostPathEquals(environments.path, args.toPath),
          ),
        );
        if (!dest) {
          const nextSelection = rewriteSelectionPath(
            env.environmentProviderSelection,
            args.fromPath,
            args.toPath,
          );
          updateManyRows(tx, environments, eq(environments.id, env.id), {
            path: args.toPath,
            ...(env.claimPath !== null &&
            sameHostPath(env.claimPath, args.fromPath)
              ? { claimPath: args.toPath }
              : {}),
            ...(nextSelection !== undefined
              ? { environmentProviderSelection: nextSelection }
              : {}),
            updatedAt: Date.now(),
          });
          envIds.push(env.id);
        } else if (
          dest.status === "ready" &&
          dest.teardownStatus === null &&
          (dest.environmentProviderId === null ||
            dest.environmentProviderId === args.checkoutProviderId)
        ) {
          const moved = tx
            .update(threads)
            .set({ environmentId: dest.id })
            .where(eq(threads.environmentId, env.id))
            .returning({ id: threads.id })
            .all();
          for (const row of moved) {
            threadIds.push(row.id);
          }
        }
      }
      return { envIds, threadIds };
    },
    { behavior: "immediate" },
  );

  if (result === "busy") {
    return "busy";
  }
  for (const envId of result.envIds) {
    notifier.notifyEnvironment(envId, ["metadata-changed"]);
  }
  for (const threadId of result.threadIds) {
    notifier.notifyThread(threadId, ["environment-changed"]);
  }
  return "moved";
}

export function bindEnvironmentPath(
  db: DbConnection,
  provisioning: EnvironmentRow,
  path: string,
): EnvironmentRow {
  return db.transaction(
    (tx) => {
      const current = loadEnvById(tx, provisioning.id);
      if (!preparationMatches(current, provisioning)) {
        throw new Error("Environment preparation is no longer current");
      }

      const existing = findOneRow(
        tx,
        environments,
        allOf(
          eq(environments.hostId, current.hostId),
          hostPathEquals(environments.path, path),
          eq(environments.projectId, current.projectId),
        ),
      );
      if (existing === null || existing.id === current.id) {
        return current;
      }
      if (
        existing.teardownStatus !== null ||
        (existing.status !== "ready" && existing.status !== "provisioning")
      ) {
        throw new Error("Workspace is not ready or cleanup is still pending");
      }
      if (existing.ownerThreadId !== null) {
        throw new Error("Workspace is still being prepared by another thread");
      }

      updateManyRows(tx, environments, eq(environments.id, current.id), {
        ownerThreadId: null,
        status: "destroyed",
        teardownStatus: "removed",
        claimPath: null,
        resource: null,
        path: null,
      });

      return updateOneRow(tx, environments, eq(environments.id, existing.id), {
        ownerThreadId: current.ownerThreadId,
        attempt: current.attempt,
        status: existing.status === "ready" ? "ready" : current.status,
        teardownStatus: current.teardownStatus,
        retireAt: current.retireAt,
        statusMessage: current.statusMessage,
        pendingLog: current.pendingLog,
        claimPath: current.claimPath,
        environmentProviderId: current.environmentProviderId,
        environmentProviderPluginId: current.environmentProviderPluginId,
        environmentProviderSelection: current.environmentProviderSelection,
        environmentProviderInstanceKey: current.environmentProviderInstanceKey,
      })!;
    },
    { behavior: "immediate" },
  );
}
