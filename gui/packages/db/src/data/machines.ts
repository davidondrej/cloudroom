import { count, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbQueryConnection } from "../connection.js";
import { environments, hosts, threads } from "../schema.js";
import { allOf, findManyRows, rowExists } from "./table-ops.js";

const LIVE_THREAD_PREDICATE = or(
  allOf(isNull(threads.archivedAt), isNull(threads.deletedAt)),
  eq(threads.status, "stopping"),
  eq(threads.status, "active"),
);

function hostLaunchMatches(
  db: DbQueryConnection,
  hostId: string,
  threadPredicate: SQL | undefined,
): boolean {
  return (
    db
      .select({ hit: sql<number>`1` })
      .from(hosts)
      .innerJoin(threads, eq(hosts.launchKey, threads.id))
      .where(
        allOf(eq(hosts.id, hostId), isNull(hosts.destroyedAt), threadPredicate),
      )
      .limit(1)
      .get() !== undefined
  );
}

function queryHostLiveThreads<TResult>(
  db: DbQueryConnection,
  hostId: string,
  mode: "exists" | "count",
): TResult {
  const base = db
    .select(mode === "count" ? { value: count() } : { value: sql<number>`1` })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(allOf(eq(environments.hostId, hostId), LIVE_THREAD_PREDICATE));
  const row = mode === "count" ? base.get() : base.limit(1).get();
  return (mode === "count" ? (row?.value ?? 0) : row !== undefined) as TResult;
}

export function listProviderMachines(
  db: DbQueryConnection,
  providerId: string,
) {
  return findManyRows(db, hosts, {
    where: eq(hosts.machineProviderId, providerId),
  });
}

export function machineHasLiveThreads(
  db: DbQueryConnection,
  hostId: string,
): boolean {
  return queryHostLiveThreads<boolean>(db, hostId, "exists");
}

export function countMachineLiveThreads(
  db: DbQueryConnection,
  hostId: string,
): number {
  return queryHostLiveThreads<number>(db, hostId, "count");
}

export function machineHasLiveThreadLaunch(
  db: DbQueryConnection,
  hostId: string,
): boolean {
  return hostLaunchMatches(db, hostId, LIVE_THREAD_PREDICATE);
}

export function machineHasStartingThreadLaunch(
  db: DbQueryConnection,
  hostId: string,
): boolean {
  return hostLaunchMatches(
    db,
    hostId,
    allOf(
      eq(threads.status, "starting"),
      isNull(threads.archivedAt),
      isNull(threads.deletedAt),
    ),
  );
}

export function machineHasProvisioningEnvironment(
  db: DbQueryConnection,
  hostId: string,
): boolean {
  return rowExists(
    db,
    environments,
    allOf(
      eq(environments.hostId, hostId),
      inArray(environments.status, ["creating", "provisioning"]),
    ),
  );
}

export function machineHasPendingThreads(
  db: DbQueryConnection,
  hostId: string,
): boolean {
  const intentJson = sql`CASE json_extract(${threads.startupContext}, '$.kind')
    WHEN 'pending' THEN json_extract(${threads.startupContext}, '$.environmentIntent')
    WHEN 'provisioning' THEN json_extract(${threads.startupContext}, '$.request.environmentIntent')
  END`;

  const joinCondition = or(
    allOf(
      eq(environments.ownerThreadId, threads.id),
      eq(threads.status, "starting"),
    ),
    allOf(
      sql`json_extract(${intentJson}, '$.type') = 'reuse'`,
      eq(environments.id, sql`json_extract(${intentJson}, '$.environmentId')`),
    ),
  );

  const targetsHost = or(
    allOf(
      eq(environments.hostId, hostId),
      inArray(environments.status, ["creating", "provisioning", "ready"]),
      isNull(environments.teardownStatus),
    ),
    sql`json_extract(${intentJson}, '$.type') = 'provider'
      AND json_extract(${intentJson}, '$.machine.type') = 'existing'
      AND json_extract(${intentJson}, '$.machine.hostId') = ${hostId}`,
  );

  return (
    db
      .select({ hit: sql<number>`1` })
      .from(threads)
      .leftJoin(environments, joinCondition)
      .where(
        allOf(
          inArray(threads.status, ["pending", "starting"]),
          isNull(threads.archivedAt),
          isNull(threads.deletedAt),
          targetsHost,
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}
