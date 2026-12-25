import { eq, inArray, isNull, ne } from "drizzle-orm";
import type {
  HostChangeKind,
  HostPlatform,
  JsonValue,
  PermissionMode,
} from "@cloudroom/domain";
import type { DbConnection, DbTransaction } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createHostId } from "../ids.js";
import { hosts } from "../schema.js";
import {
  allOf,
  assignDefined,
  findManyRows,
  findOneRow,
  insertOneRow,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";

type HostDb = DbConnection | DbTransaction;
type HostRow = typeof hosts.$inferSelect;

export interface UpsertHostInput {
  connectMachineId?: string | null;
  id?: string;
  name: string;
  type?: "persistent" | "ephemeral";
  destroyedAt?: number | null;
}

export interface UpdateHostInput {
  type?: "persistent" | "ephemeral";
  machineOperationId?: string | null;
  launchKey?: string | null;
  inputs?: JsonValue | null;
  attempt?: number;
  pendingLog?: string;
  destroyedAt?: number | null;
  lastRejectedProtocolVersion?: number | null;
  platform?: HostPlatform;
  maxPermissionMode?: PermissionMode;
  name?: string;
  machineProviderId?: string | null;
  phase?:
    | "creating"
    | "active"
    | "suspending"
    | "suspended"
    | "resuming"
    | "removing"
    | "destroyed";
  resource?: JsonValue | null;
  removeRetryAt?: number | null;
  statusMessage?: string | null;
  suspendRetryAt?: number | null;
  suspendedAt?: number | null;
  teardownAttempt?: number;
  teardownStatus?: "running" | "failed" | "removed" | null;
}

const MUTABLE_HOST_KEYS = [
  "type",
  "machineOperationId",
  "launchKey",
  "inputs",
  "attempt",
  "pendingLog",
  "destroyedAt",
  "lastRejectedProtocolVersion",
  "platform",
  "maxPermissionMode",
  "name",
  "machineProviderId",
  "phase",
  "resource",
  "removeRetryAt",
  "statusMessage",
  "suspendRetryAt",
  "suspendedAt",
  "teardownAttempt",
  "teardownStatus",
] as const;

function notifyDestroyedTransition(
  notifier: DbNotifier,
  before: HostRow | null,
  after: HostRow | null,
): void {
  if (!before || !after) {
    return;
  }
  const kind: HostChangeKind | null =
    before.destroyedAt === null && after.destroyedAt !== null
      ? "host-disconnected"
      : before.destroyedAt !== null && after.destroyedAt === null
        ? "host-connected"
        : null;
  if (kind) {
    notifier.notifyHost(after.id, [kind]);
  }
}

export function upsertHost(
  db: HostDb,
  notifier: DbNotifier,
  input: UpsertHostInput,
): HostRow {
  const now = Date.now();
  const id = input.id ?? createHostId();
  const existing = getHost(db, id);

  if (existing) {
    const updated = updateOneRow(db, hosts, eq(hosts.id, id), {
      type: input.type ?? existing.type,
      connectMachineId:
        input.connectMachineId === undefined
          ? existing.connectMachineId
          : input.connectMachineId,
      destroyedAt:
        input.destroyedAt === undefined
          ? existing.destroyedAt
          : input.destroyedAt,
      lastSeenAt: existing.lastSeenAt,
      lastRejectedProtocolVersion: existing.lastRejectedProtocolVersion,
      updatedAt: now,
    })!;
    notifyDestroyedTransition(notifier, existing, updated);
    return updated;
  }

  const created = insertOneRow(db, hosts, {
    id,
    name: input.name,
    type: input.type ?? "persistent",
    connectMachineId: input.connectMachineId ?? null,
    machineProviderId: null,
    resource: null,
    phase: "active",
    suspendedAt: null,
    statusMessage: null,
    suspendRetryAt: null,
    removeRetryAt: null,
    teardownAttempt: 0,
    teardownStatus: null,
    destroyedAt: input.destroyedAt ?? null,
    lastSeenAt: null,
    lastRejectedProtocolVersion: null,
    createdAt: now,
    updatedAt: now,
  });
  notifier.notifyHost(id, ["host-connected"]);
  return created;
}

export function markHostSeen(
  db: HostDb,
  hostId: string,
  at: number = Date.now(),
): void {
  updateManyRows(db, hosts, eq(hosts.id, hostId), {
    lastSeenAt: at,
    updatedAt: at,
  });
}

export function getHost(db: HostDb, id: string): HostRow | null {
  return findOneRow(db, hosts, eq(hosts.id, id));
}

export function getNonDestroyedHost(
  db: DbConnection,
  id: string,
): HostRow | null {
  return findOneRow(
    db,
    hosts,
    allOf(eq(hosts.id, id), isNull(hosts.destroyedAt)),
  );
}

export function getNonDestroyedHostByLaunchKey(
  db: HostDb,
  launchKey: string,
): HostRow | null {
  return findOneRow(
    db,
    hosts,
    allOf(eq(hosts.launchKey, launchKey), isNull(hosts.destroyedAt)),
  );
}

export function listHosts(db: DbConnection): HostRow[] {
  return findManyRows(db, hosts);
}

export function listPublicHosts(
  db: DbConnection,
  options?: { includeCreating?: boolean },
): HostRow[] {
  return findManyRows(db, hosts, {
    where: allOf(
      isNull(hosts.destroyedAt),
      options?.includeCreating ? undefined : ne(hosts.phase, "creating"),
    ),
  });
}

export function listNonDestroyedHostsByIds(
  db: DbConnection,
  hostIds: readonly string[],
): HostRow[] {
  if (hostIds.length === 0) {
    return [];
  }
  return findManyRows(db, hosts, {
    where: allOf(inArray(hosts.id, [...hostIds]), isNull(hosts.destroyedAt)),
  });
}

export function updateHost(
  db: DbConnection,
  notifier: DbNotifier,
  hostId: string,
  input: UpdateHostInput,
): HostRow | null {
  const existing = getHost(db, hostId);
  if (!existing) {
    return null;
  }

  const patch = assignDefined(
    { updatedAt: Date.now() } as Partial<typeof hosts.$inferInsert>,
    input,
    MUTABLE_HOST_KEYS,
  );
  const updated = updateOneRow(db, hosts, eq(hosts.id, hostId), patch);
  notifyDestroyedTransition(notifier, existing, updated);
  return updated;
}
