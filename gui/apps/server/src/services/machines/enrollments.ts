import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, gt, type SQL } from "drizzle-orm";
import {
  authApiKeys,
  getHost,
  getNonDestroyedHostByLaunchKey,
  type DbConnection,
} from "@cloudroom/db";
import type { ServerAccessGrant } from "@cloudroom/plugin-sdk";
import { isHostCleanupAllowed } from "../hosts/cleanup-context.js";
import { runSerialized } from "../lib/async-deduper.js";
import {
  DAEMON_ENROLL_CONFIG_ID,
  DAEMON_HOST_CONFIG_ID,
  hashMachineAuthKey,
  metadataHasHostId,
  type MachineAuthService,
} from "../machine-auth.js";
import { getMachineProvider } from "../plugins/plugin-machine-provider-registry.js";

const GRANT_RESOLVE_TIMEOUT_MS = 60_000;
const POLL_CADENCE_MS = 250;
const CREDENTIAL_LENGTH_CAP = 512;

export interface EnrollmentBootstrap {
  hostId: string;
  serverUrl: string;
  credential: string;
  expiresAt: number;
  headers?: ServerAccessGrant["headers"];
}

export type MachineEnrollment =
  | { state: "enrolled"; id: string; hostId: string }
  | {
      state: "pending";
      id: string;
      hostId: string;
      bootstrap: EnrollmentBootstrap;
    };

export interface MachineEnrollments {
  clearPending: (launchKey: string) => void;
  prepare: (args: {
    key: string;
    signal: AbortSignal;
  }) => Promise<MachineEnrollment>;
  waitForConnection: (args: {
    enrollmentId: string;
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<{ hostId: string }>;
}

interface EnrollmentServiceDeps {
  db: DbConnection;
  isConnected: (hostId: string) => boolean;
  machineAuth: MachineAuthService;
  serverAccess: {
    resolve: (args: {
      hostId: string;
      key: string;
      signal: AbortSignal;
    }) => Promise<ServerAccessGrant>;
  };
}

interface ActivePendingRecord {
  bootstrap: EnrollmentBootstrap;
  launchKey: string;
  owner: string;
}

function existsAuthKey(db: DbConnection, ...clauses: SQL[]): boolean {
  return (
    db
      .select({ id: authApiKeys.id })
      .from(authApiKeys)
      .where(and(...clauses))
      .limit(1)
      .get() !== undefined
  );
}

class EnrollmentRegistry {
  private readonly pendingMap = new Map<string, ActivePendingRecord>();
  private readonly prepareChains = new Map<string, Promise<unknown>>();

  constructor(private readonly serviceDeps: EnrollmentServiceDeps) {}

  private matchesOwner(
    row: NonNullable<ReturnType<typeof getHost>>,
    owner: string,
  ): boolean {
    return (
      row.machineProviderId !== null &&
      getMachineProvider(row.machineProviderId)?.pluginId === owner
    );
  }

  private isCancelled(row: {
    destroyedAt: number | null;
    id: string;
    phase: string;
  }): boolean {
    return (
      row.destroyedAt !== null ||
      row.phase === "destroyed" ||
      (row.phase === "removing" &&
        !isHostCleanupAllowed(this.serviceDeps, row.id))
    );
  }

  private async mintBootstrap(
    owner: string,
    launchKey: string,
    hostId: string,
    lockKey: string,
    signal: AbortSignal,
  ): Promise<MachineEnrollment> {
    const grant = await this.serviceDeps.serverAccess.resolve({
      hostId,
      key: lockKey,
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(GRANT_RESOLVE_TIMEOUT_MS),
      ]),
    });
    signal.throwIfAborted();

    await this.serviceDeps.machineAuth.revokeHostEnrollKeys({ hostId });
    const minted = await this.serviceDeps.machineAuth.issueHostEnrollKey({
      enrollSource: "public-multi-machine",
      hostId,
    });
    if (signal.aborted) {
      await this.serviceDeps.machineAuth.revokeHostEnrollKeys({ hostId });
      signal.throwIfAborted();
    }

    const bootstrap: EnrollmentBootstrap = {
      credential: minted.key,
      expiresAt: minted.expiresAt,
      hostId,
      serverUrl: grant.serverUrl,
      ...(grant.headers ? { headers: grant.headers } : {}),
    };
    this.pendingMap.set(hostId, { bootstrap, launchKey, owner });
    return { state: "pending", id: hostId, hostId, bootstrap };
  }

  scopeForOwner(owner: string): MachineEnrollments {
    return {
      clearPending: (launchKey) => {
        for (const [hostId, rec] of this.pendingMap) {
          if (rec.owner === owner && rec.launchKey === launchKey) {
            this.pendingMap.delete(hostId);
          }
        }
      },
      prepare: async ({ key, signal }) => {
        signal.throwIfAborted();
        if (!key.trim()) {
          throw new Error("Machine enrollment key must not be empty");
        }
        const lockKey = JSON.stringify([owner, key]);
        return runSerialized(this.prepareChains, lockKey, async () => {
          signal.throwIfAborted();
          const row = getNonDestroyedHostByLaunchKey(this.serviceDeps.db, key);
          if (!row) {
            throw new Error("Machine creation host was not found");
          }
          if (this.isCancelled(row)) {
            throw new Error("Machine enrollment was cancelled");
          }
          if (!this.matchesOwner(row, owner)) {
            throw new Error("Machine creation belongs to a different plugin");
          }
          if (row.lastSeenAt !== null || this.serviceDeps.isConnected(row.id)) {
            this.pendingMap.delete(row.id);
            return { state: "enrolled" as const, id: row.id, hostId: row.id };
          }
          return this.mintBootstrap(owner, key, row.id, lockKey, signal);
        });
      },
      waitForConnection: async ({ enrollmentId, signal, timeoutMs }) => {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
          throw new Error("Connection timeout must be positive");
        }
        const stopAt = Date.now() + timeoutMs;
        for (;;) {
          signal.throwIfAborted();
          const row = getHost(this.serviceDeps.db, enrollmentId);
          if (!row || !this.matchesOwner(row, owner)) {
            throw new Error("Machine enrollment was not found");
          }
          if (this.isCancelled(row)) {
            throw new Error("Machine enrollment was cancelled");
          }
          if (this.serviceDeps.isConnected(row.id)) {
            this.pendingMap.delete(row.id);
            return { hostId: row.id };
          }
          const leftMs = stopAt - Date.now();
          if (leftMs <= 0) {
            throw new Error("Timed out waiting for machine connection");
          }
          await sleep(Math.min(POLL_CADENCE_MS, leftMs), undefined, { signal });
        }
      },
    };
  }

  async lookupHost(
    hostId: string,
    owner: string,
  ): Promise<EnrollmentBootstrap | null> {
    const rec = this.pendingMap.get(hostId);
    const nowMs = Date.now();
    if (!rec || rec.owner !== owner || rec.bootstrap.expiresAt <= nowMs) {
      return null;
    }

    const row = getHost(this.serviceDeps.db, hostId);
    if (
      !row ||
      row.destroyedAt !== null ||
      row.phase !== "creating" ||
      this.serviceDeps.isConnected(row.id)
    ) {
      return null;
    }

    const hasDaemonKey = existsAuthKey(
      this.serviceDeps.db,
      eq(authApiKeys.configId, DAEMON_HOST_CONFIG_ID),
      eq(authApiKeys.enabled, true),
      metadataHasHostId(row.id),
    );
    if (hasDaemonKey) {
      return null;
    }

    const enrollKeyValid = existsAuthKey(
      this.serviceDeps.db,
      eq(authApiKeys.configId, DAEMON_ENROLL_CONFIG_ID),
      eq(authApiKeys.key, hashMachineAuthKey(rec.bootstrap.credential)),
      eq(authApiKeys.enabled, true),
      eq(authApiKeys.remaining, 1),
      gt(authApiKeys.expiresAt, new Date(nowMs)),
      metadataHasHostId(row.id),
    );
    if (!enrollKeyValid) {
      return null;
    }

    return this.pendingMap.get(hostId) === rec ? rec.bootstrap : null;
  }

  async lookupCredential(
    credential: string,
  ): Promise<EnrollmentBootstrap | null> {
    if (!credential || credential.length > CREDENTIAL_LENGTH_CAP) {
      return null;
    }
    for (const [hostId, rec] of this.pendingMap) {
      if (rec.bootstrap.credential !== credential) {
        continue;
      }
      const valid = await this.lookupHost(hostId, rec.owner);
      return valid?.credential === credential ? valid : null;
    }
    return null;
  }
}

export function createMachineEnrollmentService(
  serviceDeps: EnrollmentServiceDeps,
) {
  const registry = new EnrollmentRegistry(serviceDeps);
  return {
    forOwner: (owner: string): MachineEnrollments =>
      registry.scopeForOwner(owner),
    pendingBootstrapForCredential: (credential: string) =>
      registry.lookupCredential(credential),
    pendingBootstrapForHost: (req: { hostId: string; owner: string }) =>
      registry.lookupHost(req.hostId, req.owner),
  };
}
