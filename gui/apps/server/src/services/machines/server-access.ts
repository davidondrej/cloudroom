import { eq } from "drizzle-orm";
import { z } from "zod";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import { getHost, hosts } from "@cloudroom/db";
import type { ServerAccessGrant } from "@cloudroom/plugin-sdk";
import type { ServerAccessStatus } from "@cloudroom/server-contract";
import { errorMessage } from "../lib/error-log-fields.js";
import { getMachineProvider } from "../plugins/plugin-machine-provider-registry.js";
import {
  invokeServerAccessProvider,
  listServerAccessProviders,
} from "../plugins/plugin-server-access-registry.js";
import { decideWithinBox } from "../threads/dispatch-hooks.js";
import {
  ACCESS_PROBE_TIMEOUT_MS,
  accessAcquireResultSchema,
  accessAvailabilityResultSchema,
  assertSafeMachineServerUrl,
  awaitWithAbortSignal,
  DEFAULT_UNAVAILABLE_STATUS,
  loadAccessCatalog,
  type AccessAvailabilityResult,
  type AccessProviderRecord,
  type ServerAccessDeps,
} from "./server-access-policy.js";

export { machineServerUrl } from "./server-access-policy.js";

/** A remote plain-HTTP URL this server opted in to; install commands pass the opt-in on (#2194). */
export function insecureMachineUrlAllowed(url: string): boolean {
  if (isSecureOrLoopbackUrl(url)) {
    return false;
  }
  return (
    process.env.ROOM_ALLOW_INSECURE_SERVER_URL === "1" ||
    process.env.BB_ALLOW_INSECURE_SERVER_URL === "1"
  );
}

class HostServerAccessManager {
  constructor(private readonly accessDeps: ServerAccessDeps) {}

  private patchHostRow(
    hostId: string,
    fields: Partial<typeof hosts.$inferInsert>,
  ): void {
    this.accessDeps.db
      .update(hosts)
      .set(fields)
      .where(eq(hosts.id, hostId))
      .run();
  }

  private findPluginProvider(id: string): AccessProviderRecord | undefined {
    return listServerAccessProviders().find((p) => p.provider.id === id);
  }

  async inspectStatus(): Promise<ServerAccessStatus> {
    const catalog = loadAccessCatalog(this.accessDeps);
    const providers = await Promise.all(
      catalog.entries.map(async (entry) => {
        if (entry.id === "direct") {
          return { ...entry, availability: null };
        }
        const rec = catalog.byId.get(entry.id);
        const availability = rec
          ? await this.probePlugin(rec)
          : DEFAULT_UNAVAILABLE_STATUS;
        return { ...entry, availability };
      }),
    );
    return {
      defaultProviderId: catalog.defaultProviderId,
      effectiveUrl: catalog.effectiveUrl,
      providers,
      urlSource: catalog.urlSource,
    };
  }

  async acquireGrant(req: {
    hostId: string;
    key: string;
    signal: AbortSignal;
  }): Promise<ServerAccessGrant> {
    req.signal.throwIfAborted();
    const row = getHost(this.accessDeps.db, req.hostId);
    if (!row || row.destroyedAt !== null) {
      throw new Error("Machine identity is unavailable");
    }

    const catalog = loadAccessCatalog(this.accessDeps);
    const providerId = row.serverAccessProviderId ?? catalog.defaultProviderId;
    const grant =
      providerId === "direct"
        ? this.buildDirectGrant(req.hostId, catalog.effectiveUrl)
        : await this.acquirePluginGrant(providerId, req);

    if (row.serverAccessGrantId && row.serverAccessGrantId !== grant.id) {
      throw new Error("Server access provider changed its grant identity");
    }

    this.patchHostRow(req.hostId, {
      serverAccessGrantId: grant.id,
      serverAccessProviderId: providerId,
      statusMessage: null,
    });
    req.signal.throwIfAborted();
    return grant;
  }

  // Removal passes the machine plugin it started with as `owner`, so the key
  // still matches acquisition if that plugin is disabled mid-way (#2930).
  async releaseGrant(req: {
    hostId: string;
    key: string;
    owner?: string;
  }): Promise<void> {
    const row = getHost(this.accessDeps.db, req.hostId);
    const providerId = row?.serverAccessProviderId;
    if (!row || !providerId) {
      return;
    }

    if (providerId !== "direct") {
      await this.invokePluginRelease(providerId, row, req);
    }
    this.patchHostRow(req.hostId, {
      serverAccessGrantId: null,
      serverAccessProviderId: null,
    });
  }

  private async probePlugin(
    rec: AccessProviderRecord,
  ): Promise<AccessAvailabilityResult> {
    const boxed = await decideWithinBox(
      () =>
        invokeServerAccessProvider(rec, async () =>
          rec.provider.availability(),
        ),
      ACCESS_PROBE_TIMEOUT_MS,
    );
    if (!boxed.ok) {
      return DEFAULT_UNAVAILABLE_STATUS;
    }
    const parsed = accessAvailabilityResultSchema.safeParse(boxed.value);
    return parsed.success ? parsed.data : DEFAULT_UNAVAILABLE_STATUS;
  }

  private buildDirectGrant(
    hostId: string,
    effectiveUrl: string | null,
  ): ServerAccessGrant {
    if (!effectiveUrl) {
      throw new Error("Set a server URL reachable by machines");
    }
    assertSafeMachineServerUrl(effectiveUrl);
    return { id: hostId, serverUrl: effectiveUrl };
  }

  private async assertPluginReady(
    rec: AccessProviderRecord,
    signal: AbortSignal,
  ): Promise<void> {
    let availability: AccessAvailabilityResult;
    try {
      const raw = await awaitWithAbortSignal(
        invokeServerAccessProvider(rec, async () =>
          rec.provider.availability(),
        ),
        signal,
      );
      availability = accessAvailabilityResultSchema.parse(raw);
    } catch (err) {
      signal.throwIfAborted();
      // Keep the plugin boundary's scrubbed reason, but never echo invalid output (#3828).
      if (err instanceof z.ZodError) {
        throw new Error(
          "Server access provider returned an invalid availability",
        );
      }
      throw err;
    }
    signal.throwIfAborted();
    if (availability.status !== "available") {
      throw new Error(availability.message);
    }
  }

  private async acquirePluginGrant(
    providerId: string,
    req: { hostId: string; key: string; signal: AbortSignal },
  ): Promise<ServerAccessGrant> {
    const rec = this.findPluginProvider(providerId);
    if (!rec) {
      throw new Error("Server access provider is unavailable");
    }

    await this.assertPluginReady(rec, req.signal);
    this.patchHostRow(req.hostId, { serverAccessProviderId: providerId });

    try {
      const raw = await invokeServerAccessProvider(rec, () =>
        rec.provider.acquire(req),
      );
      const checked = accessAcquireResultSchema.safeParse(raw);
      if (!checked.success) {
        throw new Error("Server access provider returned an invalid grant");
      }
      if ("status" in checked.data) {
        throw new Error(checked.data.message);
      }
      assertSafeMachineServerUrl(checked.data.serverUrl);
      return checked.data;
    } catch (err) {
      this.patchHostRow(req.hostId, {
        statusMessage: err instanceof Error ? err.message : String(err),
      });
      this.accessDeps.hub.notifyHost(req.hostId, ["host-connected"]);
      throw err;
    }
  }

  private async invokePluginRelease(
    providerId: string,
    row: NonNullable<ReturnType<typeof getHost>>,
    req: { hostId: string; key: string; owner?: string },
  ): Promise<void> {
    const rec = this.findPluginProvider(providerId);
    if (!rec) {
      this.accessDeps.logger.warn(
        { hostId: req.hostId, providerId },
        "Server access provider is not installed; skipping release during machine removal",
      );
      return;
    }

    const ownerPlugin =
      req.owner ??
      (row.machineProviderId
        ? (getMachineProvider(row.machineProviderId)?.pluginId ?? null)
        : null);
    const key =
      ownerPlugin && row.launchKey
        ? JSON.stringify([ownerPlugin, row.launchKey])
        : req.key;

    try {
      await invokeServerAccessProvider(rec, () =>
        rec.provider.release({
          grantId: row.serverAccessGrantId,
          hostId: req.hostId,
          key,
        }),
      );
    } catch (err) {
      // The plugin boundary already redacts the cause; name the stage and
      // provider so the user knows which plugin to fix (#2930).
      throw new Error(
        `Couldn't release machine access through "${rec.provider.displayName}" (plugin "${rec.pluginId}"): ${errorMessage(err)}`,
      );
    }
  }
}

export function serverAccessStatus(
  accessDeps: ServerAccessDeps,
): Promise<ServerAccessStatus> {
  return new HostServerAccessManager(accessDeps).inspectStatus();
}

export const serverAccess = {
  release(
    accessDeps: ServerAccessDeps,
    req: { hostId: string; key: string; owner?: string },
  ): Promise<void> {
    return new HostServerAccessManager(accessDeps).releaseGrant(req);
  },
  resolve(
    accessDeps: ServerAccessDeps,
    req: { hostId: string; key: string; signal: AbortSignal },
  ): Promise<ServerAccessGrant> {
    return new HostServerAccessManager(accessDeps).acquireGrant(req);
  },
};
