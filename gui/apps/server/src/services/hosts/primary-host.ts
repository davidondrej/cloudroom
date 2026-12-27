import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getHost, listPublicHosts } from "@cloudroom/db";
import { HOST_ID_FILE_NAME } from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import {
  requireConnectedHostSession,
  requireNonDestroyedHostWithStatus,
} from "../lib/entity-lookup.js";

type HostDeps = Pick<AppDeps, "config" | "db" | "hub">;

class PrimaryHostLocator {
  constructor(private readonly deps: Pick<AppDeps, "config" | "db">) {}

  readConfiguredId(): string | null {
    return readPrimaryHostIdFromDataDir({ dataDir: this.deps.config.dataDir });
  }

  isConfiguredLocalPrimary(hostId: string): boolean {
    // A single public host can be a remote daemon. Never infer tool access.
    if (this.readConfiguredId() !== hostId) {
      return false;
    }
    const record = getHost(this.deps.db, hostId);
    if (
      !record ||
      record.destroyedAt !== null ||
      record.connectMachineId !== null
    ) {
      return false;
    }
    return record.phase !== "removing" && record.phase !== "destroyed";
  }

  resolveBestCandidate(hub: AppDeps["hub"]): string | null {
    const configured = this.readConfiguredId();
    if (configured !== null) {
      const record = getHost(this.deps.db, configured);
      if (record && record.destroyedAt === null) {
        return record.id;
      }
    }

    const publicHosts = listPublicHosts(this.deps.db);
    const livePublic = publicHosts.filter((h) => hub.hasDaemonForHost(h.id));
    if (livePublic.length === 1) {
      return livePublic[0]!.id;
    }
    return publicHosts.length === 1 ? publicHosts[0]!.id : null;
  }
}

export function readPrimaryHostIdFromDataDir(args: {
  dataDir: string;
}): string | null {
  const filePath = join(args.dataDir, HOST_ID_FILE_NAME);
  try {
    const content = readFileSync(filePath, "utf8").trim();
    return content || null;
  } catch {
    return null;
  }
}

export function isPrimaryHost(
  deps: Pick<AppDeps, "config" | "db">,
  hostId: string,
): boolean {
  return new PrimaryHostLocator(deps).isConfiguredLocalPrimary(hostId);
}

export function resolvePrimaryHostId(deps: HostDeps): string | null {
  return new PrimaryHostLocator(deps).resolveBestCandidate(deps.hub);
}

export function requirePrimaryHostId(deps: HostDeps): string {
  const resolved = resolvePrimaryHostId(deps);
  if (resolved !== null) {
    return resolved;
  }
  throw new ApiError(
    502,
    "host_unavailable",
    "Local host daemon is not initialized",
  );
}

export function assertUsableHostId(
  deps: HostDeps,
  args: { hostId: string },
): void {
  requireNonDestroyedHostWithStatus(deps, args.hostId);
}

export function requireConnectedPrimaryHostId(deps: HostDeps): string {
  const primaryId = requirePrimaryHostId(deps);
  requireNonDestroyedHostWithStatus(deps, primaryId);
  requireConnectedHostSession(deps, primaryId);
  return primaryId;
}
