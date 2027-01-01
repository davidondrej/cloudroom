import {
  getEnvironment,
  getHost,
  getNonDestroyedHost,
  getProject,
  getSessionById,
  getThread,
  listPublicHosts,
  type DbConnection,
  type EnvironmentRow,
  type HostDaemonSessionRow,
} from "@cloudroom/db";
import type { Host } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { NotificationHub } from "../../ws/hub.js";
import {
  destroyedHostUnavailableDetails,
  goneThreadEnvironmentDetails,
  hostNotConnectedError,
  inactiveHostUnavailableDetails,
  threadEnvironmentUnavailableDetails,
  throwEnvironmentNotReady,
  throwHostUnavailable,
  throwProjectUnavailable,
  throwThreadEnvironmentUnavailable,
  type HostNotConnectedStep,
} from "./lifecycle-api-errors.js";

type HostRow = NonNullable<ReturnType<typeof getHost>>;
type ProjectRow = NonNullable<ReturnType<typeof getProject>>;
type ThreadRow = NonNullable<ReturnType<typeof getThread>>;
type StandardProjectRow = ProjectRow & { kind: "standard" };

interface HostLookupDeps {
  db: DbConnection;
  hub: Pick<
    NotificationHub,
    "getDaemonDisconnectedAt" | "getDaemonSessionIdForHost" | "hasDaemonForHost"
  >;
}

interface ThreadEnvironmentLookup {
  environment: EnvironmentRow;
  thread: ThreadRow;
}

function notFound(code: string, subject: string): never {
  throw new ApiError(404, code, `${subject} not found`);
}

function activeDaemonSession(
  deps: HostLookupDeps,
  hostId: string,
): HostDaemonSessionRow | null {
  const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
  if (!sessionId) return null;
  const session = getSessionById(deps.db, { sessionId });
  return session && session.hostId === hostId && session.status === "active"
    ? session
    : null;
}

export function toHostResponse(row: HostRow, status: Host["status"]): Host {
  const teardown =
    row.teardownStatus === null
      ? null
      : { attempt: row.teardownAttempt, status: row.teardownStatus };
  return {
    createdAt: row.createdAt,
    id: row.id,
    lastRejectedProtocolVersion: row.lastRejectedProtocolVersion,
    lastSeenAt: row.lastSeenAt,
    lifecycle: {
      message: row.statusMessage,
      pendingLog: row.pendingLog,
      phase: row.phase,
      suspendedAt: row.suspendedAt,
      teardown,
    },
    machineProviderId: row.machineProviderId,
    maxPermissionMode: row.maxPermissionMode,
    name: row.name,
    platform: row.platform,
    status,
    type: row.type,
    updatedAt: row.updatedAt,
  };
}

function hostRecord(deps: HostLookupDeps, row: HostRow): Host {
  return toHostResponse(
    row,
    activeDaemonSession(deps, row.id) ? "connected" : "disconnected",
  );
}

function loadActiveHost(db: DbConnection, hostId: string): HostRow {
  const host = getHost(db, hostId);
  if (!host) notFound("host_not_found", "Host");
  if (host.destroyedAt !== null) {
    throwHostUnavailable(
      404,
      "Host is unavailable",
      destroyedHostUnavailableDetails(host.destroyedAt),
    );
  }
  return host;
}

export function findHostDataDir(
  deps: HostLookupDeps,
  hostId: string,
): string | null {
  return activeDaemonSession(deps, hostId)?.dataDir ?? null;
}

export function listPublicHostsWithStatus(
  deps: HostLookupDeps,
  options?: { includeCreating?: boolean },
): Host[] {
  return listPublicHosts(deps.db, options).map((row) => hostRecord(deps, row));
}

export function requireNonDestroyedHostWithStatus(
  deps: HostLookupDeps,
  hostId: string,
): Host {
  return hostRecord(deps, loadActiveHost(deps.db, hostId));
}

export function getNonDestroyedHostWithStatus(
  deps: HostLookupDeps,
  hostId: string,
): Host | null {
  const host = getNonDestroyedHost(deps.db, hostId);
  return host ? hostRecord(deps, host) : null;
}

export function requireConnectedHostSession(
  deps: HostLookupDeps,
  hostId: string,
  refusal?: HostNotConnectedStep,
): HostDaemonSessionRow {
  const host = loadActiveHost(deps.db, hostId);
  const session = activeDaemonSession(deps, hostId);
  const details = inactiveHostUnavailableDetails(
    session ? "connected" : "disconnected",
    host,
  );
  if (details.reason === "suspended") {
    throwHostUnavailable(502, "Host is suspended", details);
  }
  if (!session) {
    if (refusal) throw hostNotConnectedError(deps.hub, host, details, refusal);
    throwHostUnavailable(502, "Host is not connected", details);
  }
  return session;
}

export function requireProject(
  db: DbConnection,
  projectId: string,
): ProjectRow {
  const project = getProject(db, projectId);
  if (!project) notFound("project_not_found", "Project");
  return project;
}

export function requirePublicProject(
  db: DbConnection,
  projectId: string,
): ProjectRow {
  const project = requireProject(db, projectId);
  if (project.deletedAt !== null) {
    throwProjectUnavailable({
      reason: "pending_deletion",
      deletedAt: project.deletedAt,
    });
  }
  return project;
}

export function requirePublicStandardProject(
  db: DbConnection,
  projectId: string,
): StandardProjectRow {
  const project = requirePublicProject(db, projectId);
  if (project.kind !== "standard") notFound("project_not_found", "Project");
  return project as StandardProjectRow;
}

function loadThread(db: DbConnection, threadId: string): ThreadRow {
  const thread = getThread(db, threadId);
  if (!thread) notFound("thread_not_found", "Thread");
  return thread;
}

export function requirePublicThread(
  db: DbConnection,
  threadId: string,
): ThreadRow {
  const thread = loadThread(db, threadId);
  const project = getProject(db, thread.projectId);
  if (thread.deletedAt !== null || !project || project.deletedAt !== null) {
    notFound("thread_not_found", "Thread");
  }
  return thread;
}

export function requireEnvironment(
  db: DbConnection,
  environmentId: string,
): EnvironmentRow {
  const environment = getEnvironment(db, environmentId);
  if (!environment) notFound("environment_not_found", "Environment");
  return environment;
}

export function requireReadyEnvironment(
  db: DbConnection,
  environmentId: string,
): EnvironmentRow & { path: string; status: "ready" } {
  const environment = requireEnvironment(db, environmentId);
  if (environment.status !== "ready" || !environment.path) {
    throwEnvironmentNotReady(environment);
  }
  return { ...environment, path: environment.path, status: "ready" };
}

export function resolveThreadEnvironment(
  db: DbConnection,
  thread: ThreadRow,
): ThreadEnvironmentLookup {
  if (!thread.environmentId) {
    throwThreadEnvironmentUnavailable(
      threadEnvironmentUnavailableDetails("never_attached", null),
    );
  }
  const environment = requireEnvironment(db, thread.environmentId);
  const gone = goneThreadEnvironmentDetails(environment);
  if (gone) throwThreadEnvironmentUnavailable(gone);
  return { environment, thread };
}

export function requireThreadEnvironment(
  db: DbConnection,
  threadId: string,
): ThreadEnvironmentLookup {
  return resolveThreadEnvironment(db, loadThread(db, threadId));
}

export function requirePublicThreadEnvironment(
  db: DbConnection,
  threadId: string,
): ThreadEnvironmentLookup {
  return resolveThreadEnvironment(db, requirePublicThread(db, threadId));
}
