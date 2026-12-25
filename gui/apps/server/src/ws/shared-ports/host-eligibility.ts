import {
  getNonDestroyedHost,
  getSessionById,
  type DbConnection,
} from "@cloudroom/db";
import { ApiError } from "../../errors.js";
import type { NotificationHub } from "../hub.js";

export interface HostConnectCapability {
  hasMachineCredential: boolean;
  sessionId: string;
}

export interface SharedPortEligibilityDeps {
  db: DbConnection;
  hub: Pick<
    NotificationHub,
    "getEffectiveDaemonLeaseExpiresAt" | "sendDaemonMessage"
  >;
}

export interface SharedPortHostRecord {
  connectMachineId: string | null;
  id: string;
  name: string;
}

export type HostShareAccessStatus =
  | { status: "empty_host_id" }
  | { status: "unknown_host" }
  | { host: SharedPortHostRecord; status: "unenrolled" }
  | { host: SharedPortHostRecord; status: "offline" }
  | { host: SharedPortHostRecord; status: "missing_session_credential" }
  | { host: SharedPortHostRecord; leaseActive: boolean; status: "ready" };

export function parseSortedUniquePorts(ports: readonly number[]): number[] {
  const validPorts = new Set<number>();
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(
        `shared port ${String(port)} must be an integer between 1 and 65535`,
      );
    }
    validPorts.add(port);
  }
  return [...validPorts].sort((a, b) => a - b);
}

export function unionSortedPorts(
  groups: Iterable<readonly number[]>,
): number[] {
  const all = new Set<number>();
  for (const group of groups) {
    for (const port of group) {
      all.add(port);
    }
  }
  return [...all].sort((a, b) => a - b);
}

export function createUnenrolledHostApiError(
  host: Pick<SharedPortHostRecord, "id" | "name">,
): ApiError {
  return new ApiError(
    409,
    "connect_host_unenrolled",
    `cannot share ports from host "${host.name}" (${host.id}) because it has no Cloudroom Connect machine credential; enroll it via Connect in Settings > Machines`,
    false,
  );
}

export function createOfflineHostApiError(
  host: Pick<SharedPortHostRecord, "id" | "name">,
): ApiError {
  return new ApiError(
    503,
    "connect_host_offline",
    `cannot share ports from host "${host.name}" (${host.id}) because it is not connected right now; bring the host online and try again`,
    true,
  );
}

/**
 * Single policy evaluator classifying whether a host is known, enrolled with
 * Connect, connected with a live session lease, and carrying a machine credential.
 */
export function evaluateHostShareAccess(
  deps: SharedPortEligibilityDeps,
  hostId: string,
  capability: HostConnectCapability | null,
): HostShareAccessStatus {
  if (hostId.trim().length === 0) {
    return { status: "empty_host_id" };
  }
  const host = getNonDestroyedHost(deps.db, hostId);
  if (!host) {
    return { status: "unknown_host" };
  }
  if (host.connectMachineId === null) {
    return { host, status: "unenrolled" };
  }
  if (!capability) {
    return { host, status: "offline" };
  }

  const session = getSessionById(deps.db, { sessionId: capability.sessionId });
  if (!session || session.hostId !== hostId || session.status !== "active") {
    return { host, status: "offline" };
  }
  const effectiveLease = deps.hub.getEffectiveDaemonLeaseExpiresAt(
    session.id,
    session.leaseExpiresAt,
  );
  if (!capability.hasMachineCredential) {
    return { host, status: "missing_session_credential" };
  }
  return { host, leaseActive: effectiveLease > Date.now(), status: "ready" };
}
