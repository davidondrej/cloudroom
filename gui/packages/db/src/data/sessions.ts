import { desc, eq, inArray, sql } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { createHostDaemonSessionId } from "../ids.js";
import type { DbNotifier } from "../notifier.js";
import { hostDaemonSessions } from "../schema.js";
import { markHostSeen } from "./hosts.js";
import {
  allOf,
  findManyRows,
  findOneRow,
  insertOneRow,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";

export type HostDaemonSessionRow = typeof hostDaemonSessions.$inferSelect;

export interface GetSessionByIdArgs {
  sessionId: string;
}

export interface GetLatestSessionForHostArgs {
  hostId: string;
}

export interface ListLatestSessionsForHostsArgs {
  hostIds: readonly string[];
}

export interface OpenSessionInput {
  dataDir: string;
  heartbeatIntervalMs: number;
  hostId: string;
  hostName: string;
  instanceId: string;
  leaseTimeoutMs: number;
  protocolVersion: number;
}

const LATEST_SESSION_ORDER = [
  desc(hostDaemonSessions.updatedAt),
  desc(hostDaemonSessions.createdAt),
  desc(
    sql<number>`CASE WHEN ${hostDaemonSessions.status} = 'active' THEN 1 ELSE 0 END`,
  ),
  desc(hostDaemonSessions.id),
] as const;

export function openSession(
  db: DbConnection,
  input: OpenSessionInput,
): HostDaemonSessionRow {
  const now = Date.now();
  const id = createHostDaemonSessionId();

  updateManyRows(
    db,
    hostDaemonSessions,
    allOf(
      eq(hostDaemonSessions.hostId, input.hostId),
      eq(hostDaemonSessions.status, "active"),
    ),
    {
      status: "closed",
      closedAt: now,
      closeReason: "replaced",
      updatedAt: now,
    },
  );

  const session = insertOneRow(db, hostDaemonSessions, {
    id,
    hostId: input.hostId,
    instanceId: input.instanceId,
    hostName: input.hostName,
    dataDir: input.dataDir,
    protocolVersion: input.protocolVersion,
    heartbeatIntervalMs: input.heartbeatIntervalMs,
    leaseTimeoutMs: input.leaseTimeoutMs,
    status: "active",
    leaseExpiresAt: now + input.leaseTimeoutMs,
    createdAt: now,
    updatedAt: now,
  });

  markHostSeen(db, input.hostId, now);
  return session;
}

export function closeSession(
  db: DbConnection,
  notifier: DbNotifier,
  sessionId: string,
  closeReason: string,
): HostDaemonSessionRow | null {
  const existing = findOneRow(
    db,
    hostDaemonSessions,
    eq(hostDaemonSessions.id, sessionId),
  );
  if (!existing || existing.status !== "active") {
    return existing;
  }

  const now = Date.now();
  const updated = updateOneRow(
    db,
    hostDaemonSessions,
    eq(hostDaemonSessions.id, sessionId),
    {
      status: "closed",
      closedAt: now,
      closeReason,
      updatedAt: now,
    },
  );

  markHostSeen(db, existing.hostId, now);
  notifier.notifyHost(existing.hostId, ["host-disconnected"]);
  return updated;
}

export function getLatestSessionForHost(
  db: DbQueryConnection,
  args: GetLatestSessionForHostArgs,
): HostDaemonSessionRow | null {
  return findOneRow(
    db,
    hostDaemonSessions,
    eq(hostDaemonSessions.hostId, args.hostId),
    LATEST_SESSION_ORDER,
  );
}

export function listLatestSessionsForHosts(
  db: DbQueryConnection,
  args: ListLatestSessionsForHostsArgs,
): HostDaemonSessionRow[] {
  const distinctHostIds = [...new Set(args.hostIds)];
  if (distinctHostIds.length === 0) {
    return [];
  }

  const newestForHost = sql`${hostDaemonSessions.id} = (
    SELECT s.id
    FROM host_daemon_sessions AS s
    WHERE s.host_id = ${hostDaemonSessions.hostId}
    ORDER BY
      s.updated_at DESC,
      s.created_at DESC,
      (s.status = 'active') DESC,
      s.id DESC
    LIMIT 1
  )`;

  return findManyRows(db, hostDaemonSessions, {
    where: allOf(
      inArray(hostDaemonSessions.hostId, distinctHostIds),
      newestForHost,
    ),
  });
}

export function getSessionById(
  db: DbQueryConnection,
  args: GetSessionByIdArgs,
): HostDaemonSessionRow | null {
  return findOneRow(
    db,
    hostDaemonSessions,
    eq(hostDaemonSessions.id, args.sessionId),
  );
}

export function heartbeatSession(
  db: DbConnection,
  sessionId: string,
  leaseExpiresAt: number,
): HostDaemonSessionRow | null {
  const now = Date.now();
  const updated = updateOneRow(
    db,
    hostDaemonSessions,
    eq(hostDaemonSessions.id, sessionId),
    { leaseExpiresAt, updatedAt: now },
  );
  if (updated) {
    markHostSeen(db, updated.hostId, now);
  }
  return updated;
}
