import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getHost, listPublicHosts, type DbConnection } from "@cloudroom/db";
import { HOST_ID_FILE_NAME } from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import {
  requireConnectedHostSession,
  requireNonDestroyedHostWithStatus,
} from "../lib/entity-lookup.js";

type PrimaryHostDeps = Pick<AppDeps, "config" | "db" | "hub">;

interface ReadPrimaryHostIdArgs {
  dataDir: string;
}

interface AssertUsableHostIdArgs {
  hostId: string;
}

function primaryHostUnavailableError(): ApiError {
  return new ApiError(
    502,
    "host_unavailable",
    "Local host daemon is not initialized",
  );
}

export function readPrimaryHostIdFromDataDir(
  args: ReadPrimaryHostIdArgs,
): string | null {
  try {
    const value = readFileSync(
      join(args.dataDir, HOST_ID_FILE_NAME),
      "utf8",
    ).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function resolveSinglePublicHostId(
  db: DbConnection,
  include: (host: ReturnType<typeof listPublicHosts>[number]) => boolean = () =>
    true,
): string | null {
  const hosts = listPublicHosts(db).filter(include);
  if (hosts.length !== 1) {
    return null;
  }
  const host = hosts[0];
  return host?.id ?? null;
}

export function isPrimaryHost(
  deps: Pick<AppDeps, "config" | "db">,
  hostId: string,
): boolean {
  const host = getHost(deps.db, hostId);
  if (
    host === null ||
    host.destroyedAt !== null ||
    host.phase === "removing" ||
    host.phase === "destroyed" ||
    host.connectMachineId !== null
  ) {
    return false;
  }
  // A single public host can be a remote daemon. Never infer tool access.
  return readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) === hostId;
}

export function resolvePrimaryHostId(deps: PrimaryHostDeps): string | null {
  const configured = readPrimaryHostIdFromDataDir({
    dataDir: deps.config.dataDir,
  });
  const configuredHost =
    configured === null ? null : getHost(deps.db, configured);
  return (
    (configuredHost?.destroyedAt === null ? configuredHost.id : null) ??
    resolveSinglePublicHostId(deps.db, (host) =>
      deps.hub.hasDaemonForHost(host.id),
    ) ??
    resolveSinglePublicHostId(deps.db)
  );
}

export function requirePrimaryHostId(deps: PrimaryHostDeps): string {
  const hostId = resolvePrimaryHostId(deps);
  if (!hostId) {
    throw primaryHostUnavailableError();
  }
  return hostId;
}

export function assertUsableHostId(
  deps: PrimaryHostDeps,
  args: AssertUsableHostIdArgs,
): void {
  requireNonDestroyedHostWithStatus(deps, args.hostId);
}

export function requireConnectedPrimaryHostId(deps: PrimaryHostDeps): string {
  const hostId = requirePrimaryHostId(deps);
  requireNonDestroyedHostWithStatus(deps, hostId);
  requireConnectedHostSession(deps, hostId);
  return hostId;
}
