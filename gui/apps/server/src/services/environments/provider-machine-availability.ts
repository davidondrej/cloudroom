import { getProjectSourceByHost } from "@cloudroom/db";
import { isLocalPathProjectSource } from "@cloudroom/domain";
import type { SystemEnvironmentProvider } from "@cloudroom/server-contract";
import type { WorkSessionDeps } from "../../types.js";
import {
  getNonDestroyedHostWithStatus,
  listPublicHostsWithStatus,
  requirePublicProject,
} from "../lib/entity-lookup.js";
import type { PluginEnvironmentProviderRecord } from "../plugins/plugin-environment-provider-registry.js";
import {
  environmentProviderMatchesContext,
  resolveGitCheckoutAvailability,
  resolvePluginEnvironmentProviderAvailability,
} from "./provider-availability.js";

type AvailabilityResult = NonNullable<
  SystemEnvironmentProvider["availability"]
>;
type ProviderDef = PluginEnvironmentProviderRecord["provider"];
type HostWithStatus = NonNullable<
  ReturnType<typeof getNonDestroyedHostWithStatus>
>;

const STALE_AFTER_MS = 10 * 60_000;

interface CachedProbe {
  inFlight: Promise<void> | null;
  snapshot: AvailabilityResult | null;
  updatedAt: number;
}

function loadHostContext(
  deps: WorkSessionDeps,
  projectId: string,
  hostId: string,
) {
  const project = requirePublicProject(deps.db, projectId);
  const host = getNonDestroyedHostWithStatus(deps, hostId);
  if (host === null) {
    return null;
  }
  const source = getProjectSourceByHost(deps.db, project.id, host.id);
  const checkout =
    source !== null && isLocalPathProjectSource(source)
      ? { path: source.path }
      : null;
  return { checkout, host, project };
}

class MachineAvailabilityRegistry {
  private byProvider = new WeakMap<ProviderDef, Map<string, CachedProbe>>();

  clear(): void {
    this.byProvider = new WeakMap();
  }

  private lookup(provider: ProviderDef, key: string): CachedProbe | undefined {
    return this.byProvider.get(provider)?.get(key);
  }

  private ensureEntry(provider: ProviderDef, key: string): CachedProbe {
    let map = this.byProvider.get(provider);
    if (!map) {
      map = new Map();
      this.byProvider.set(provider, map);
    }
    let entry = map.get(key);
    if (!entry) {
      entry = { inFlight: null, snapshot: null, updatedAt: 0 };
      map.set(key, entry);
    }
    return entry;
  }

  private async evaluateProbe(
    deps: WorkSessionDeps,
    record: PluginEnvironmentProviderRecord,
    projectId: string,
    hostId: string,
  ): Promise<AvailabilityResult> {
    const ctx = loadHostContext(deps, projectId, hostId);
    if (ctx === null) {
      return {
        message: "This machine no longer exists.",
        status: "unavailable",
      };
    }

    if (record.provider.requires.gitCheckout && ctx.checkout !== null) {
      const gitResult = await resolveGitCheckoutAvailability(deps, {
        hostId: ctx.host.id,
        path: ctx.checkout.path,
      });
      if (gitResult.status !== "available") {
        return { message: gitResult.message, status: gitResult.status };
      }
    }

    const resolved = await resolvePluginEnvironmentProviderAvailability(
      record,
      {
        gitRemote: ctx.project.gitRemoteUrl,
        host: ctx.host,
        project: ctx.project,
        projectCheckout: ctx.checkout,
      },
    );
    return resolved.ok
      ? resolved.availability
      : { message: resolved.message, status: "unavailable" };
  }

  readForHost(
    deps: WorkSessionDeps,
    record: PluginEnvironmentProviderRecord,
    projectId: string,
    host: HostWithStatus,
  ): AvailabilityResult | null {
    const cacheKey = `${projectId}\u0000${host.id}`;
    const existing = this.lookup(record.provider, cacheKey);
    const connected =
      host.status === "connected" &&
      deps.hub.getDaemonSessionIdForHost(host.id) !== null;

    if (!connected) {
      return existing?.snapshot ?? null;
    }
    if (existing !== undefined) {
      const stillValid =
        existing.snapshot !== null &&
        Date.now() - existing.updatedAt < STALE_AFTER_MS;
      if (stillValid || existing.inFlight !== null) {
        return existing.snapshot;
      }
    }

    const entry = this.ensureEntry(record.provider, cacheKey);
    entry.inFlight = this.evaluateProbe(deps, record, projectId, host.id)
      .then((next) => {
        const changed = JSON.stringify(entry.snapshot) !== JSON.stringify(next);
        entry.snapshot = next;
        entry.updatedAt = Date.now();
        if (changed) {
          deps.hub.notifySystem(["environment-availability-changed"]);
        }
      })
      .catch((caught: unknown) => {
        const text = caught instanceof Error ? caught.message : String(caught);
        deps.logger.warn(
          `Environment provider "${record.provider.id}" machine availability probe failed: ${text}`,
        );
      })
      .finally(() => {
        entry.inFlight = null;
      });
    return entry.snapshot;
  }
}

const registry = new MachineAvailabilityRegistry();

export function invalidateEnvironmentProviderMachineAvailability(): void {
  registry.clear();
}

export function environmentProviderMachineAvailability(
  deps: WorkSessionDeps,
  record: PluginEnvironmentProviderRecord,
  query: { hostId?: string; projectId: string },
): Record<string, AvailabilityResult | null> {
  const hostPool: HostWithStatus[] =
    query.hostId === undefined
      ? listPublicHostsWithStatus(deps)
      : [getNonDestroyedHostWithStatus(deps, query.hostId)].filter(
          (row): row is HostWithStatus => row !== null,
        );

  const eligibleHosts = hostPool.filter(
    (host) =>
      host.type === "persistent" &&
      environmentProviderMatchesContext(deps, record, {
        hostId: host.id,
        projectId: query.projectId,
      }),
  );

  return Object.fromEntries(
    eligibleHosts.map((host) => [
      host.id,
      registry.readForHost(deps, record, query.projectId, host),
    ]),
  );
}
